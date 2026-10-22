/* User-controlled BOT sidebar width. Viewport changes alone never collapse it. */
(function (root) {
  'use strict';
  var MIN_WIDTH = 60;
  var MAX_WIDTH = 360;
  var COMPACT_WIDTH = 112;
  var DEFAULT_KEY = 'openbot.sidebar.width.v1';
  var initialized = false;

  function defaultWidth() {
    var value = parseFloat(root.getComputedStyle(root.document.documentElement).getPropertyValue('--ob-sidebar-width'));
    return Number.isFinite(value) ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, value)) : 232;
  }

  function savedWidth() {
    try {
      var value = parseFloat(root.localStorage.getItem(DEFAULT_KEY));
      return Number.isFinite(value) ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, value)) : null;
    } catch (_) { return null; }
  }

  function init() {
    if (initialized) return;
    var sidebar = root.document.getElementById('sidebar');
    var handle = root.document.getElementById('sidebar-resize-handle');
    var app = root.document.getElementById('app');
    if (!sidebar || !handle || !app) return;
    initialized = true;

    function apply(width, manual, persist) {
      width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(width)));
      if (manual) {
        sidebar.style.width = width + 'px';
        sidebar.style.flexBasis = width + 'px';
        sidebar.dataset.manualWidth = 'true';
        sidebar.dataset.compact = width <= COMPACT_WIDTH ? 'true' : 'false';
      } else {
        sidebar.style.removeProperty('width');
        sidebar.style.removeProperty('flex-basis');
        delete sidebar.dataset.manualWidth;
        delete sidebar.dataset.compact;
      }
      handle.setAttribute('aria-valuenow', String(width));
      if (persist) {
        try {
          if (manual) root.localStorage.setItem(DEFAULT_KEY, String(width));
          else root.localStorage.removeItem(DEFAULT_KEY);
        } catch (_) { /* Width remains usable for this window when storage is unavailable. */ }
      }
    }

    var stored = savedWidth();
    if (stored !== null) apply(stored, true, false);
    else apply(sidebar.getBoundingClientRect().width || defaultWidth(), false, false);

    var drag = null;
    handle.addEventListener('pointerdown', function (event) {
      if (event.button !== undefined && event.button !== 0) return;
      event.preventDefault();
      drag = { pointerId: event.pointerId };
      handle.setPointerCapture(event.pointerId);
      root.document.body.dataset.sidebarResizing = 'true';
      apply(event.clientX - app.getBoundingClientRect().left, true, false);
    });
    handle.addEventListener('pointermove', function (event) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      apply(event.clientX - app.getBoundingClientRect().left, true, false);
    });
    function endDrag(event) {
      if (!drag || (event && event.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
      var width = sidebar.getBoundingClientRect().width || defaultWidth();
      drag = null;
      delete root.document.body.dataset.sidebarResizing;
      try { root.localStorage.setItem(DEFAULT_KEY, String(Math.round(width))); } catch (_) { /* Keep the width in this window. */ }
    }
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);
    handle.addEventListener('lostpointercapture', endDrag);
    handle.addEventListener('dblclick', function () { apply(defaultWidth(), false, true); });
    handle.addEventListener('keydown', function (event) {
      var width = sidebar.getBoundingClientRect().width || defaultWidth();
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        var step = event.shiftKey ? 32 : 12;
        apply(width + (event.key === 'ArrowRight' ? step : -step), true, true);
      } else if (event.key === 'Home') {
        event.preventDefault(); apply(defaultWidth(), false, true);
      } else if (event.key === 'End') {
        event.preventDefault(); apply(MAX_WIDTH, true, true);
      }
    });
    root.addEventListener('resize', function () {
      if (!sidebar.dataset.manualWidth) handle.setAttribute('aria-valuenow', String(Math.round(sidebar.getBoundingClientRect().width || defaultWidth())));
    });
  }

  root.OpenBotSidebarResize = { init: init };
})(window);
