/* OpenBot owns the dialog and the origin; dsh.fish owns the embedded market. */
(function () {
  'use strict';

  const prefix = 'openbot-dsh-hub:';
  let current;

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function close() {
    const view = current;
    if (!view) return false;
    current = undefined;
    window.clearTimeout(view.timeout);
    window.removeEventListener('message', view.receive);
    if (view.dialog.open) view.dialog.close();
    view.dialog.remove();
    if (view.restoreFocus?.isConnected) view.restoreFocus.focus({ preventScroll: true });
    if (typeof view.onClose === 'function') view.onClose({ botId: view.botId, url: view.url });
    return true;
  }

  function open({ botId, botName, url, title, onClose, onOpenLink, onOpenWorkbench } = {}) {
    if (typeof botId !== 'string' || !botId || typeof url !== 'string') return false;
    let frameUrl;
    try { frameUrl = new URL(url); } catch { return false; }
    if (frameUrl.protocol !== 'openbot-dsh:' || !/^[a-z0-9-]+$/.test(frameUrl.hostname) ||
        frameUrl.username || frameUrl.password || frameUrl.port ||
        !['/', '/index.html'].includes(frameUrl.pathname)) return false;

    if (current?.url === url && current.botId === botId) return true;
    close();
    const isZh = document.documentElement.lang.toLowerCase().startsWith('zh');
    const cleanBotName = typeof botName === 'string' && botName.trim()
      ? botName.trim()
      : (typeof title === 'string' && title.includes('·') ? title.split('·').pop().trim() : '');
    const label = title || (isZh ? 'DSH 插件市场' : 'DSH plugin market');
    frameUrl.pathname = '/index.html';
    frameUrl.search = 'lang=' + (isZh ? 'zh' : 'en');
    frameUrl.hash = '';
    // WHATWG URL.origin reports 'null' for custom schemes. Electron's
    // registered standard protocol still has a tuple security origin.
    const origin = frameUrl.protocol + '//' + frameUrl.host;

    const dialog = makeElement('dialog', 'ob-dsh-hub');
    dialog.setAttribute('closedby', 'any');
    const contextBar = makeElement('div', 'ob-dsh-hub__context-bar');
    const contextCopy = makeElement('div', 'ob-dsh-hub__context-copy');
    const heading = makeElement('h3', 'ob-dsh-hub__title', label);
    heading.id = 'ob-dsh-hub-title';
    dialog.setAttribute('aria-labelledby', heading.id);
    const targetDisplay = cleanBotName || (isZh ? '当前 Bot' : 'Current Bot');
    contextCopy.append(
      heading,
      makeElement('span', 'ob-dsh-hub__context-badge', isZh ? '当前装配 Bot：' + targetDisplay : 'Target Bot: ' + targetDisplay),
      makeElement('span', 'ob-dsh-hub__context-note', isZh
        ? '安装后可直接在对话中让它调用，或到右侧「工作台」打开可视化面板'
        : 'Once installed, invoke directly in chat or open its visual panel in Workbench')
    );
    const contextActions = makeElement('div', 'ob-dsh-hub__context-actions');
    const jumpWorkbenchBtn = makeElement('button', 'ob-dsh-hub__dismiss', isZh ? '去右侧工作台' : 'Open Workbench');
    jumpWorkbenchBtn.type = 'button';
    jumpWorkbenchBtn.addEventListener('click', () => {
      close();
      if (typeof onOpenWorkbench === 'function') onOpenWorkbench();
      else if (typeof window.__openbotFocusRightWorkbench === 'function') window.__openbotFocusRightWorkbench();
    });
    const topCloseBtn = makeElement('button', 'ob-dsh-hub__dismiss', isZh ? '完成并返回' : 'Done');
    topCloseBtn.type = 'button';
    topCloseBtn.addEventListener('click', close);
    contextActions.append(jumpWorkbenchBtn, topCloseBtn);
    contextBar.append(contextCopy, contextActions);

    const loading = makeElement('div', 'ob-dsh-hub__loading');
    const status = makeElement('p', 'ob-dsh-hub__status', isZh ? '正在打开扩展插件市场…' : 'Opening the DSH plugin market…');
    status.setAttribute('role', 'status');
    const dismiss = makeElement('button', 'ob-dsh-hub__dismiss', isZh ? '返回对话' : 'Back to conversation');
    dismiss.type = 'button';
    dismiss.autofocus = true;
    dismiss.addEventListener('click', close);
    loading.append(status, dismiss);

    const frame = makeElement('iframe', 'ob-dsh-hub__frame');
    frame.title = label;
    frame.hidden = true;
    // The upstream search form needs its submit event. The child CSP still
    // blocks all form navigation through form-action 'none'.
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
    frame.referrerPolicy = 'no-referrer';
    const view = {
      botId, url, onClose, dialog, restoreFocus: document.activeElement,
      receive(event) {
        if (current !== view || event.origin !== origin || event.source !== frame.contentWindow) return;
        const message = event.data;
        if (message?.type === prefix + 'ready' && frame.hidden) {
          window.clearTimeout(view.timeout);
          frame.hidden = false;
          loading.hidden = true;
          if (cleanBotName) {
            try { frame.contentWindow.postMessage({ type: prefix + 'context', botName: cleanBotName }, origin); } catch (_) {}
          }
          frame.focus();
        } else if (message?.type === prefix + 'error') {
          fail();
        } else if (message?.type === prefix + 'close') {
          close();
        } else if (message?.type === prefix + 'external' && typeof onOpenLink === 'function' &&
                   typeof message.url === 'string' && message.url.length <= 4096) {
          let external;
          try { external = new URL(message.url); } catch { return; }
          if (external.protocol === 'https:' && external.hostname && !external.username && !external.password) {
            onOpenLink(external.href);
          }
        }
      }
    };
    function fail() {
      if (current !== view) return;
      window.clearTimeout(view.timeout);
      frame.remove();
      loading.hidden = false;
      status.textContent = isZh ? '无法打开 DSH 插件市场。请返回后重试。' : 'Could not open the DSH plugin market. Go back and try again.';
      dismiss.focus();
    }

    current = view;
    window.addEventListener('message', view.receive);
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
    dialog.addEventListener('close', () => { if (current === view) close(); });
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (ev) => {
        const r = dialog.getBoundingClientRect();
        return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
      };
      dialog.addEventListener('pointerdown', (ev) => {
        pressedOutside = (ev.pointerType !== 'mouse' || ev.button === 0) && isOutside(ev);
      });
      dialog.addEventListener('pointerup', (ev) => {
        if (pressedOutside && (ev.pointerType !== 'mouse' || ev.button === 0) && isOutside(ev) && current === view) {
          close();
        }
        pressedOutside = false;
      });
      dialog.addEventListener('pointercancel', () => { pressedOutside = false; });
    }
    dialog.append(contextBar, loading, frame);
    frame.src = frameUrl.href;
    document.body.append(dialog);
    dialog.showModal();
    view.timeout = window.setTimeout(fail, 10000);
    return true;
  }

  window.OpenBotDshHub = Object.freeze({ open, close });
}());
