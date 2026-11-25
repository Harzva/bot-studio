(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.OpenBotMcpActivity = api;
    if (typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
      try { root.dispatchEvent(new root.CustomEvent('openbot-mcp-activity-ready', { detail: api })); } catch (_) {}
    }
    if (typeof root.document === 'object' && root.document && root.grokbot &&
        typeof root.grokbot.onCliBridgeTaskEvent === 'function' && !root.__OPENBOT_MCP_ACTIVITY_NO_AUTO__) {
      api.init({ bridge: root.grokbot });
    }
  }
})(typeof window === 'object' ? window : null, function (root) {
  'use strict';

  var DEFAULT_AUTO_HIDE_MS = 12000;
  var MAX_RECENT_ITEMS = 4;
  var ACTIVE_STATUSES = { running: true, queued: true };
  var activeController = null;

  function defaultTr(zh, en) {
    if (root && root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function') {
      return root.OpenBotI18n.t(zh, en);
    }
    var lang = root && root.document && root.document.documentElement
      ? root.document.documentElement.lang : '';
    return String(lang || '').toLowerCase().indexOf('en') === 0 ? en : zh;
  }

  function statusMeta(status, tr) {
    switch (String(status || '')) {
      case 'running':
        return { label: tr('运行中', 'Running'), tone: 'running' };
      case 'queued':
        return { label: tr('排队中', 'Queued'), tone: 'running' };
      case 'completed':
        return { label: tr('已完成', 'Completed'), tone: 'completed' };
      case 'failed':
        return { label: tr('执行失败', 'Failed'), tone: 'failed' };
      case 'canceled':
        return { label: tr('已取消', 'Canceled'), tone: 'canceled' };
      default:
        return { label: tr('待核对', 'Unknown'), tone: 'unknown' };
    }
  }

  function formatDuration(createdAt, updatedAt, tr) {
    if (!Number.isFinite(createdAt) || !Number.isFinite(updatedAt) || updatedAt < createdAt) return '';
    var ms = updatedAt - createdAt;
    if (ms < 1000) return ms + ' ms';
    return (ms / 1000).toFixed(ms >= 10000 ? 1 : 2) + (tr(' 秒', 's'));
  }

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function create(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var doc = opts.document || (root && root.document) || null;
    var bridge = opts.bridge || (root && root.grokbot) || null;
    var tr = typeof opts.tr === 'function' ? opts.tr : defaultTr;
    var onSelectBot = typeof opts.onSelectBot === 'function' ? opts.onSelectBot : null;
    var autoHideMs = Number.isFinite(opts.autoHideMs) && opts.autoHideMs >= 0 ? opts.autoHideMs : DEFAULT_AUTO_HIDE_MS;
    var setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout;
    var clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout;

    var state = {
      items: [],
      expandedId: '',
      dismissed: false,
      destroyed: false,
    };

    var toastEl = null;
    var hideTimer = null;
    var unsub = null;

    function clearHideTimer() {
      if (hideTimer !== null) {
        try { clearTimer(hideTimer); } catch (_) {}
        hideTimer = null;
      }
    }

    function hasActiveTasks() {
      return state.items.some(function (item) {
        return Boolean(item && ACTIVE_STATUSES[item.status]);
      });
    }

    function scheduleAutoHide() {
      clearHideTimer();
      if (state.destroyed || state.dismissed || !state.items.length || hasActiveTasks()) return;
      hideTimer = setTimer(function () {
        hideTimer = null;
        if (!state.destroyed && !hasActiveTasks()) {
          state.dismissed = true;
          render();
        }
      }, autoHideMs);
    }

    function ensureToastEl() {
      if (!doc || !doc.body) return null;
      if (toastEl && toastEl.isConnected) return toastEl;
      var existing = doc.getElementById('mcp-activity-toast');
      if (existing) {
        toastEl = existing;
        return toastEl;
      }
      var node = doc.createElement('aside');
      node.id = 'mcp-activity-toast';
      node.className = 'ob-mcp-activity-toast';
      node.setAttribute('role', 'status');
      node.setAttribute('aria-live', 'polite');
      node.setAttribute('aria-label', tr('MCP 外部子任务动态', 'External MCP subagent activity'));
      node.hidden = true;
      doc.body.appendChild(node);
      toastEl = node;
      return toastEl;
    }

    function hide() {
      clearHideTimer();
      state.dismissed = true;
      render();
    }

    function handleEvent(payload) {
      if (state.destroyed || !payload || typeof payload !== 'object' || !payload.id) return;
      var id = String(payload.id);
      var entry = {
        id: id,
        botId: String(payload.botId || ''),
        botName: String(payload.botName || payload.botId || tr('未知 Bot', 'Unknown Bot')),
        status: String(payload.status || 'running'),
        errorCode: payload.errorCode ? String(payload.errorCode) : null,
        createdAt: Number.isFinite(payload.createdAt) ? payload.createdAt : Date.now(),
        updatedAt: Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now(),
        preview: typeof payload.preview === 'string' ? payload.preview.slice(0, 120) : '',
      };

      var next = [entry];
      for (var i = 0; i < state.items.length && next.length < MAX_RECENT_ITEMS; i++) {
        if (state.items[i].id !== id) next.push(state.items[i]);
      }
      state.items = next;
      state.dismissed = false;
      render();
      scheduleAutoHide();
    }

    function render() {
      var container = ensureToastEl();
      if (!container) return;
      if (state.destroyed || state.dismissed || !state.items.length) {
        container.hidden = true;
        container.replaceChildren();
        return;
      }

      container.hidden = false;
      container.replaceChildren();

      var activeCount = state.items.filter(function (item) {
        return Boolean(ACTIVE_STATUSES[item.status]);
      }).length;

      var head = el(doc, 'div', 'ob-mcp-activity-head');
      var titleGroup = el(doc, 'div', 'ob-mcp-activity-head-copy');
      titleGroup.appendChild(el(doc, 'span', 'ob-mcp-activity-title', tr('外部 MCP 协同动态', 'External MCP Activity')));
      if (activeCount > 0) {
        titleGroup.appendChild(el(doc, 'span', 'ob-mcp-activity-count', tr(activeCount + ' 项进行中', activeCount + ' active')));
      }

      var dismissBtn = el(doc, 'button', 'ob-mcp-activity-dismiss', '×');
      dismissBtn.type = 'button';
      dismissBtn.setAttribute('aria-label', tr('收起外部动态提示', 'Dismiss MCP activity toast'));
      dismissBtn.title = tr('收起提示', 'Dismiss');
      dismissBtn.addEventListener('click', function () { hide(); });

      head.append(titleGroup, dismissBtn);
      container.appendChild(head);

      var list = el(doc, 'div', 'ob-mcp-activity-list');
      state.items.forEach(function (item) {
        var row = el(doc, 'div', 'ob-mcp-activity-item');
        row.dataset.taskId = item.id;
        row.dataset.status = item.status;

        var top = el(doc, 'div', 'ob-mcp-activity-item-top');
        var botBtn = el(doc, 'button', 'ob-mcp-activity-bot-btn', item.botName);
        botBtn.type = 'button';
        botBtn.title = tr('切换到 Bot「' + item.botName + '」', 'Switch to Bot "' + item.botName + '"');
        botBtn.addEventListener('click', function () {
          var switched = false;
          if (onSelectBot && item.botId) {
            try { switched = Boolean(onSelectBot(item.botId, item)); } catch (_) { switched = false; }
          }
          if (!switched && root && typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
            try {
              root.dispatchEvent(new root.CustomEvent('openbot:mcp-activity-select-bot', {
                detail: { botId: item.botId, taskId: item.id, task: item },
              }));
            } catch (_) {}
          }
          if (!switched) {
            state.expandedId = state.expandedId === item.id ? '' : item.id;
            render();
          }
        });

        var meta = statusMeta(item.status, tr);
        var statusBtn = el(doc, 'button', 'ob-mcp-activity-status-pill');
        statusBtn.type = 'button';
        statusBtn.dataset.tone = meta.tone;
        statusBtn.setAttribute('aria-expanded', String(state.expandedId === item.id));
        statusBtn.title = tr('点击查看任务状态详情', 'Click to view task details');
        statusBtn.appendChild(el(doc, 'span', 'ob-mcp-activity-dot'));
        statusBtn.appendChild(el(doc, 'span', '', meta.label));
        statusBtn.addEventListener('click', function () {
          state.expandedId = state.expandedId === item.id ? '' : item.id;
          render();
        });

        top.append(botBtn, statusBtn);
        row.appendChild(top);

        if (item.preview) {
          row.appendChild(el(doc, 'p', 'ob-mcp-activity-preview', item.preview));
        }

        if (state.expandedId === item.id) {
          var detail = el(doc, 'div', 'ob-mcp-activity-detail');
          detail.appendChild(el(doc, 'div', 'ob-mcp-activity-detail-line', tr('任务：', 'Task: ') + item.id));
          if (item.errorCode) {
            detail.appendChild(el(doc, 'div', 'ob-mcp-activity-detail-line is-error', tr('错误码：', 'Error: ') + item.errorCode));
          }
          var dur = formatDuration(item.createdAt, item.updatedAt, tr);
          if (dur) {
            detail.appendChild(el(doc, 'div', 'ob-mcp-activity-detail-line', tr('耗时：', 'Elapsed: ') + dur));
          }
          row.appendChild(detail);
        }

        list.appendChild(row);
      });
      container.appendChild(list);
    }

    if (bridge && typeof bridge.onCliBridgeTaskEvent === 'function') {
      unsub = bridge.onCliBridgeTaskEvent(function (payload) {
        handleEvent(payload);
      });
    }

    function configure(nextOpts) {
      if (!nextOpts || typeof nextOpts !== 'object') return;
      if (typeof nextOpts.onSelectBot === 'function') onSelectBot = nextOpts.onSelectBot;
      if (typeof nextOpts.tr === 'function') tr = nextOpts.tr;
      if (Number.isFinite(nextOpts.autoHideMs) && nextOpts.autoHideMs >= 0) autoHideMs = nextOpts.autoHideMs;
      if (state.items.length && !state.dismissed) render();
    }

    function destroy() {
      state.destroyed = true;
      clearHideTimer();
      if (typeof unsub === 'function') {
        try { unsub(); } catch (_) {}
      }
      unsub = null;
      if (toastEl && toastEl.parentNode) {
        toastEl.parentNode.removeChild(toastEl);
      }
      toastEl = null;
      if (activeController === controller) activeController = null;
    }

    var controller = {
      bridge: bridge,
      configure: configure,
      handleEvent: handleEvent,
      hide: hide,
      render: render,
      destroy: destroy,
      getState: function () { return state; },
    };
    return controller;
  }

  function init(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var nextBridge = opts.bridge || (root && root.grokbot) || null;
    if (activeController && !activeController.getState().destroyed) {
      if (!nextBridge || activeController.bridge === nextBridge) {
        activeController.configure(opts);
        return activeController;
      }
      activeController.destroy();
    }
    activeController = create(opts);
    return activeController;
  }

  return {
    DEFAULT_AUTO_HIDE_MS: DEFAULT_AUTO_HIDE_MS,
    create: create,
    init: init,
    getController: function () { return activeController; },
  };
});
