'use strict';

const { validBotId } = require('./persistence');
const crypto = require('crypto');

// Browser tools share ScreenManager's queue, ownership and durable action gate.
// A snapshot is an observation, never a second authority or browser lifetime.
function installBrowserManager(ScreenManager) {
  const proto = ScreenManager.prototype;
  const locate = (manager, botId) => {
    if (!validBotId(botId)) throw manager._failure('BAD_BOT_ID', '机器人 ID 无效');
    const session = manager.sessions.get(botId);
    if (!session || session.closed) throw manager._failure('SCREEN_NOT_RUNNING', '浏览器尚未打开');
    return session;
  };
  const stamp = (manager, session, data) => ({ ...data,
    botId: session.botId, screenId: session.screenId,
    sessionId: session.browserSessionId || (session.browserSessionId = crypto.randomUUID()),
    scope: 'personal', profileId: session.botId,
    generation: session.generation, inputRevision: session.inputRevision,
    owner: session.owner });

  proto.browserSnapshot = async function (botId, options) {
    let session;
    try { session = locate(this, botId); } catch (e) { return this._error(e); }
    return this._enqueue(session, options, async (ticket, signal) => {
      const wc = session.win.webContents;
      if (typeof wc.browserSnapshot !== 'function') throw this._failure('BROWSER_DOM_UNAVAILABLE', '当前浏览器不支持元素操作，可使用同一浏览器截图');
      const documentRevision = session.documentRevision || 0;
      const data = await this._await(wc.browserSnapshot({ signal,
        assertActive: () => this._guard(session, ticket, false) }), signal, ticket.trackDependency);
      this._guard(session, ticket, false);
      if (documentRevision !== (session.documentRevision || 0)) throw this._failure('STALE_BROWSER_SNAPSHOT', '读取时页面已导航，请重新读取');
      if (data?.ok === false) return stamp(this, session, data);
      if (!data || typeof data.snapshotId !== 'string' || !data.snapshotId ||
          !Array.isArray(data.nodes) || typeof data.text !== 'string' ||
          typeof data.pageId !== 'string' || typeof data.documentId !== 'string') {
        throw this._failure('BROWSER_SNAPSHOT_INVALID', '浏览器未返回有效页面观察，请重新读取');
      }
      const snapshotId = data.snapshotId;
      if (ticket.actor === 'agent') {
        session.observedGeneration = session.generation;
        session.observedRevision = session.inputRevision;
        session.browserObservation = { snapshotId, generation: session.generation,
          inputRevision: session.inputRevision, documentRevision, pageId: data.pageId, documentId: data.documentId };
      }
      return stamp(this, session, { ...data, ok: true, snapshotId, source: 'browser-dom', observationSource: 'browser-dom',
        untrusted: true, observedRevision: session.observedRevision });
    }, false);
  };

  proto.browserAct = async function (botId, action, options) {
    let session;
    try { session = locate(this, botId); } catch (e) { return this._error(e); }
    if (!action || typeof action !== 'object' || Array.isArray(action)) return { ok: false, code: 'BAD_BROWSER_ACTION', message: '浏览器操作参数无效' };
    const readOnly = action.type === 'wait';
    return this._enqueue(session, options, async (ticket, signal) => {
      const wc = session.win.webContents;
      if (typeof wc.browserAction !== 'function') throw this._failure('BROWSER_DOM_UNAVAILABLE', '当前浏览器不支持元素操作，可使用截图');
      const assertActive = () => {
        this._guard(session, ticket, !readOnly);
        if (!readOnly && ticket.actor === 'agent' && !ticket.observationConsumed) {
          const observed = session.browserObservation;
          if (!observed || action.snapshotId !== observed.snapshotId ||
              observed.generation !== session.generation || observed.inputRevision !== session.inputRevision ||
              observed.documentRevision !== (session.documentRevision || 0)) {
            throw this._failure('STALE_BROWSER_SNAPSHOT', '网页引用已失效，请先重新读取页面');
          }
        }
      };
      let dispatched = false;
      const beforeDispatch = nativeAction => {
        assertActive();
        if (readOnly) throw this._failure('BAD_BROWSER_ACTION', '等待操作不能派发输入');
        if (dispatched) return;
        if (ticket.beforeDispatch) {
          const result = ticket.beforeDispatch(nativeAction || action);
          if (result && typeof result.then === 'function') throw this._failure('ACTION_AUTHORITY_INVALID', '浏览器输入授权必须同步核实');
          assertActive();
        }
        session.inputRevision++;
        ticket.inputRevision = session.inputRevision;
        ticket.observationConsumed = true;
        session.observedGeneration = null;
        session.observedRevision = null;
        session.browserObservation = null;
        session.lastFrame = null;
        session.lastFrameRevision = null;
        session.lastFrameGeneration = null;
        dispatched = true;
        ticket.actionApplied = true;
        if (ticket.actionState) ticket.actionState.actionApplied = true;
      };
      assertActive();
      const pending = Promise.resolve().then(() => wc.browserAction(action, {
        signal, assertActive, beforeDispatch, trackDependency: ticket.trackDependency
      }));
      this._track(pending, ticket.trackDependency);
      let result;
      try { result = await this._await(pending, signal); }
      finally {
        // A canceled caller may return promptly, but the queue cannot be reused
        // until an already dispatched browser operation has actually settled.
        if (signal.aborted) await pending.catch(() => {});
      }
      this._guard(session, ticket, false);
      if (!result || typeof result !== 'object') throw this._failure('BROWSER_RESULT_UNKNOWN', '浏览器未返回执行结果，请重新观察，勿重复提交');
      return stamp(this, session, { ...result, ok: result.ok !== false,
        ...(dispatched ? { actionApplied: true, requiresObservation: true } : {}) });
    }, !readOnly);
  };

  for (const [method, backend, empty] of [
    ['browserTabs', 'browserTabs', { tabs: [] }],
    ['browserFiles', 'browserFiles', { files: [] }]
  ]) {
    proto[method] = async function (botId, options) {
      let session;
      try { session = locate(this, botId); } catch (e) { return this._error(e); }
      return this._enqueue(session, options, async (ticket, signal) => {
        const wc = session.win.webContents;
        if (typeof wc[backend] !== 'function') return stamp(this, session, { ok: true, ...empty });
        const data = await this._await(wc[backend]({ signal, assertActive: () => this._guard(session, ticket, false) }), signal, ticket.trackDependency);
        this._guard(session, ticket, false);
        return stamp(this, session, { ok: true, ...data });
      }, false);
    };
  }

  proto.registerBrowserUpload = async function (botId, filePath, metadata, options) {
    let session;
    try { session = locate(this, botId); } catch (e) { return this._error(e); }
    return this._enqueue(session, options, async (ticket, signal) => {
      this._guard(session, ticket, true);
      const wc = session.win.webContents;
      if (typeof wc.registerBrowserUpload !== 'function') throw this._failure('BROWSER_FILES_UNAVAILABLE', '浏览器文件通道不可用');
      if (ticket.beforeDispatch) {
        const guarded = ticket.beforeDispatch();
        if (guarded && typeof guarded.then === 'function') throw this._failure('ACTION_AUTHORITY_INVALID', '附件登记授权必须同步核实');
        this._guard(session, ticket, true);
      }
      const data = await this._await(wc.registerBrowserUpload(filePath, metadata), signal, ticket.trackDependency);
      this._guard(session, ticket, false);
      return stamp(this, session, { ok: true, ...data });
    }, false);
  };

  // This host-only method takes an opaque artifact ID. No filesystem path is
  // accepted from the renderer or model, and no path leaves the backend.
  proto.readBrowserDownload = async function (botId, fileId, options) {
    let session;
    try { session = locate(this, botId); } catch (e) { return this._error(e); }
    return this._enqueue(session, options, async (ticket, signal) => {
      const backend = session.win.webContents.browserBackend;
      if (typeof backend?.readDownload !== 'function') throw this._failure('BROWSER_FILES_UNAVAILABLE', '浏览器文件通道不可用');
      const data = await this._await(backend.readDownload(fileId), signal, ticket.trackDependency);
      this._guard(session, ticket, false);
      return stamp(this, session, { ok: true, ...data });
    }, false);
  };
}

module.exports = { installBrowserManager };
