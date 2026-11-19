/* User-controlled BOT sidebar width. Viewport changes alone never collapse it. */
(function (root) {
  'use strict';
  var MIN_WIDTH = 60;
  var MAX_WIDTH = 360;
  var COMPACT_WIDTH = 112;
  var MIN_CHAT_WIDTH = 220;
  var DEFAULT_KEY = 'openbot.sidebar.width.v1';
  var EXPANDED_KEY = 'openbot.sidebar.expanded-width.v1';
  var initialized = false;

  function defaultWidth() {
    var value = parseFloat(root.getComputedStyle(root.document.documentElement).getPropertyValue('--ob-sidebar-width'));
    return Number.isFinite(value) ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, value)) : 248;
  }

  function savedWidth(key) {
    try {
      var stored = root.localStorage.getItem(key);
      if (!/^\d+(?:\.\d+)?$/.test(stored)) return null;
      var value = Math.round(Number(stored));
      return value >= MIN_WIDTH && value <= MAX_WIDTH ? value : null;
    } catch (_) { return null; }
  }

  function init() {
    if (initialized) return;
    var sidebar = root.document.getElementById('sidebar');
    var handle = root.document.getElementById('sidebar-resize-handle');
    var app = root.document.getElementById('app');
    if (!sidebar || !handle || !app || !root.document.getElementById('btn-toggle-sidebar')) return;
    initialized = true;

    var toggle = root.document.getElementById('btn-toggle-sidebar');
    var body = root.document.body;
    var mac = /mac/i.test(root.navigator.platform);
    var shortcut = mac ? '⇧⌘S' : 'Ctrl+Shift+S';
    var preferredWidth = savedWidth(DEFAULT_KEY);
    var expandedWidth = savedWidth(EXPANDED_KEY);
    var linkedSessions;
    var sidebarHidden;
    var drag = null;
    if (expandedWidth <= COMPACT_WIDTH) expandedWidth = null;
    handle.setAttribute('aria-controls', sidebar.id);

    function rememberExpanded(width) {
      if (width <= COMPACT_WIDTH || width > MAX_WIDTH) return;
      expandedWidth = Math.round(width);
      try { root.localStorage.setItem(EXPANDED_KEY,String(expandedWidth)); } catch (_) {}
    }
    function storePreferredWidth(width) {
      preferredWidth = width;
      if (width > COMPACT_WIDTH) rememberExpanded(width);
      try {
        if (width === null) root.localStorage.removeItem(DEFAULT_KEY);
        else root.localStorage.setItem(DEFAULT_KEY, String(width));
      } catch (_) { /* Width remains usable for this window when storage is unavailable. */ }
    }
    function updateToggle(compact) {
      toggle.setAttribute('aria-expanded', String(!compact));
      toggle.setAttribute('aria-keyshortcuts', mac ? 'Meta+Shift+S' : 'Control+Shift+S');
      var zh = compact ? '展开侧栏' : '收起侧栏', en = compact ? 'Expand sidebar' : 'Collapse sidebar';
      for (var pair of [['zh',zh],['en',en]]) {
        toggle.setAttribute('data-i18n-aria-label-'+pair[0],pair[1]);
        toggle.setAttribute('data-i18n-title-'+pair[0],pair[1]+' ('+shortcut+')');
      }
      var label = root.document.documentElement.lang.startsWith('en') ? en : zh;
      toggle.setAttribute('aria-label',label);
      toggle.title=label+' ('+shortcut+')';
    }
    function minimumWidth(maximum) {
      return linkedSessions ? Math.min(maximum, defaultWidth()) : MIN_WIDTH;
    }
    function maximumWidth() {
      var sidebarOffset = sidebar.getBoundingClientRect().left - app.getBoundingClientRect().left;
      var available = Math.floor(app.clientWidth - sidebarOffset - handle.offsetWidth - MIN_CHAT_WIDTH);
      return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, available));
    }
    function boundedWidth(width) {
      var maximum = maximumWidth();
      return Math.max(minimumWidth(maximum), Math.min(maximum, Math.round(width)));
    }
    function currentWidth() {
      return Math.round(sidebar.getBoundingClientRect().width || defaultWidth());
    }
    function renderWidth(width) {
      var maximum = maximumWidth();
      var minimum = minimumWidth(maximum);
      sidebar.style.maxWidth = maximum < MAX_WIDTH ? maximum + 'px' : '';
      sidebar.style.minWidth = linkedSessions && minimum < defaultWidth() ? minimum + 'px' : '';
      var compact = width !== null && width <= COMPACT_WIDTH && !linkedSessions;
      if (width !== null) {
        var bounded = Math.max(minimum, Math.min(maximum, Math.round(width)));
        sidebar.style.width = bounded + 'px';
        sidebar.style.flexBasis = bounded + 'px';
        sidebar.dataset.manualWidth = 'true';
        sidebar.dataset.compact = String(compact);
      } else {
        sidebar.style.removeProperty('width');
        sidebar.style.removeProperty('flex-basis');
        delete sidebar.dataset.manualWidth;
        delete sidebar.dataset.compact;
      }
      handle.setAttribute('aria-valuemin', String(minimum));
      handle.setAttribute('aria-valuemax', String(maximum));
      handle.setAttribute('aria-valuenow', String(currentWidth()));
      updateToggle(compact);
    }
    function linkedHasCompactPreference() {
      return linkedSessions && preferredWidth !== null && preferredWidth <= COMPACT_WIDTH;
    }
    function layoutPreference() {
      return linkedHasCompactPreference() ? expandedWidth || defaultWidth() : preferredWidth;
    }
    function commitWidth(width) {
      if (linkedHasCompactPreference()) {
        rememberExpanded(width ?? defaultWidth());
        renderWidth(layoutPreference());
      } else {
        if (width === null) rememberExpanded(defaultWidth());
        storePreferredWidth(width);
        renderWidth(width);
      }
    }
    function releaseDrag() {
      if (!drag) return;
      var pointerId = drag.pointerId;
      drag = null;
      delete body.dataset.sidebarResizing;
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    }

    function syncLayout() {
      var linked = body.dataset.workspacePerspectiveExperiment === 'true' && body.dataset.ouwView === 'projects';
      var hidden = body.dataset.chatFocus === 'true' || body.dataset.jarvisMode === 'true';
      if (linked === linkedSessions && hidden === sidebarHidden) return;
      linkedSessions = linked;
      sidebarHidden = hidden;
      restoreLayout();
    }
    syncLayout();
    new root.MutationObserver(syncLayout).observe(body, {
      attributes: true,
      attributeFilter: ['data-workspace-perspective-experiment', 'data-ouw-view', 'data-chat-focus', 'data-jarvis-mode']
    });

    function toggleWidth() {
      if (drag || linkedSessions) return;
      if (sidebar.dataset.compact === 'true') {
        commitWidth(expandedWidth || defaultWidth());
      } else {
        rememberExpanded(preferredWidth ?? defaultWidth());
        commitWidth(MIN_WIDTH);
      }
    }
    toggle.addEventListener('click', toggleWidth);
    root.document.addEventListener('keydown', function(event) {
      if (linkedSessions || event.defaultPrevented || event.repeat || event.isComposing || event.altKey || !event.shiftKey ||
          event.key.toLowerCase() !== 's' || (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey)) return;
      var editor = event.target.closest?.('input,textarea,[contenteditable="true"]');
      if (editor && editor.id !== 'chat-input') return;
      if (root.document.querySelector('dialog[open],#modal-mask:not(.hidden)') || toggle.getClientRects().length === 0) return;
      event.preventDefault(); toggleWidth();
    });

    handle.addEventListener('pointerdown', function (event) {
      if (drag || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      handle.focus({preventScroll:true});
      handle.setPointerCapture(event.pointerId);
      drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: currentWidth() };
      body.dataset.sidebarResizing = 'true';
    });
    handle.addEventListener('pointermove', function (event) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      var width = boundedWidth(drag.startWidth + event.clientX - drag.startX);
      if (width !== currentWidth()) renderWidth(width);
    });
    function restoreLayout() {
      releaseDrag();
      if (!sidebarHidden) renderWidth(layoutPreference());
    }
    handle.addEventListener('pointerup', function (event) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      var width = currentWidth();
      var startWidth = drag.startWidth;
      if (width === startWidth) {
        restoreLayout();
        return;
      }
      releaseDrag();
      if (width <= COMPACT_WIDTH) rememberExpanded(preferredWidth ?? defaultWidth());
      commitWidth(width);
    });
    function handleCancel(event) {
      if (drag && event.pointerId === drag.pointerId) restoreLayout();
    }
    handle.addEventListener('pointercancel', handleCancel);
    handle.addEventListener('lostpointercapture', handleCancel);
    handle.addEventListener('dblclick', function () { commitWidth(null); });
    handle.addEventListener('keydown', function (event) {
      if (drag) {
        if (event.key === 'Escape') {
          event.preventDefault();
          restoreLayout();
        }
        return;
      }
      var width = currentWidth();
      var next;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        var step = event.shiftKey ? 32 : 12;
        next = boundedWidth(width + (event.key === 'ArrowRight' ? step : -step));
      } else if (event.key === 'Home') {
        next = null;
      } else if (event.key === 'End') {
        next = maximumWidth();
      } else return;
      event.preventDefault();
      if (next !== width) commitWidth(next);
    });
    new root.ResizeObserver(restoreLayout).observe(app);
  }

  root.OpenBotSidebarResize = { init: init };
})(window);
