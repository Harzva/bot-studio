/* Renderer UI controller for Bot Studio Floating MCP Activity HUD. */
(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.OpenBotMcpActivityHudUi = api;
    if (
      typeof root.document === 'object' &&
      root.document &&
      root.mcpHud &&
      !root.__OPENBOT_MCP_HUD_NO_AUTO__
    ) {
      api.init({ document: root.document, bridge: root.mcpHud });
    }
  }
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  var DRAG_THRESHOLD_PX = 5;
  var ACTIVE_STATUSES = { running: true, queued: true };

  function isAwaitingReview(item) {
    if (!item || item.status !== 'queued') return false;
    var phase = item.activity && item.activity.phase;
    var blockCode = item.queueBlock && item.queueBlock.code;
    return phase === 'awaiting-review' || blockCode === 'EXECUTOR_OUTCOME_UNKNOWN';
  }

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearChildren(node) {
    if (!node) return;
    if (typeof node.replaceChildren === 'function') {
      node.replaceChildren();
      return;
    }
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function statusMeta(status, isEn) {
    switch (String(status || '')) {
      case 'running':
        return { label: isEn ? 'Running' : '运行中', tone: 'running' };
      case 'queued':
        return { label: isEn ? 'Queued' : '排队中', tone: 'running' };
      case 'completed':
        return { label: isEn ? 'Completed' : '已完成', tone: 'completed' };
      case 'failed':
        return { label: isEn ? 'Failed' : '执行失败', tone: 'failed' };
      case 'canceled':
        return { label: isEn ? 'Canceled' : '已取消', tone: 'canceled' };
      default:
        return { label: isEn ? 'Unknown' : '待核对', tone: 'unknown' };
    }
  }

  function formatDurationMs(ms, isEn) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return Math.round(ms) + ' ms';
    var sec = ms / 1000;
    if (sec < 60) return sec.toFixed(sec >= 10 ? 1 : 2) + (isEn ? 's' : ' 秒');
    var mins = Math.floor(sec / 60);
    var rem = Math.round(sec % 60);
    return isEn ? (mins + 'm ' + rem + 's') : (mins + ' 分 ' + rem + ' 秒');
  }

  function provenanceLabel(item, isEn) {
    var provenance = item && item.provenance;
    if (!provenance || typeof provenance !== 'object') return '';
    if (provenance.kind === 'delegated') return isEn ? 'Delegated' : '外派';
    return isEn ? 'External MCP' : '外部 MCP';
  }

  function provenanceDetail(item, isEn) {
    var provenance = item && item.provenance;
    if (!provenance || typeof provenance !== 'object') return '';
    var parts = [];
    var source = provenanceLabel(item, isEn);
    if (source) parts.push((isEn ? 'Source: ' : '来源：') + source);
    if (provenance.caller) parts.push((isEn ? 'Caller: ' : '调用方：') + provenance.caller);
    var steps = item && item.activity && Array.isArray(item.activity.steps) ? item.activity.steps : [];
    var toolName = steps.length ? (steps[0].name || steps[0].label || '') : '';
    if (toolName) parts.push((isEn ? 'Tool: ' : '工具：') + toolName);
    return parts.join(isEn ? ' · ' : ' · ');
  }

  function computeBadgeSummary(view, isEn) {
    var tasks = Array.isArray(view && view.tasks) ? view.tasks : [];
    var activeCount = Number.isFinite(view && view.activeCount)
      ? view.activeCount
      : tasks.filter(function (t) { return Boolean(t && ACTIVE_STATUSES[t.status]); }).length;

    if (!tasks.length && activeCount === 0) {
      return { tone: 'idle', label: 'Bot Studio · MCP' };
    }

    if (activeCount > 0) {
      var activeTasks = tasks.filter(function (t) { return Boolean(t && ACTIVE_STATUSES[t.status]); });
      if (activeCount === 1 && activeTasks[0]) {
        var first = activeTasks[0];
        if (isAwaitingReview(first)) {
          return { tone: 'unknown', label: isEn ? 'MCP · Needs review' : 'MCP · 待核对' };
        }
        var tools = first.activity && Number.isFinite(first.activity.toolCount) ? first.activity.toolCount : 0;
        var sourceLabel = provenanceLabel(first, isEn);
        if (tools > 0) {
          return {
            tone: 'running',
            label: sourceLabel
              ? sourceLabel + ' · ' + first.botName + ' · ' + (isEn ? (tools + ' tools') : (tools + ' 工具'))
              : first.botName + ' · ' + (isEn ? (tools + ' tools') : (tools + ' 工具')),
          };
        }
        if (sourceLabel) return { tone: 'running', label: sourceLabel + ' · ' + first.botName };
      }
      if (activeTasks.some(isAwaitingReview)) {
        return { tone: 'unknown', label: isEn ? 'MCP · Needs review' : 'MCP · 待核对' };
      }
      return {
        tone: 'running',
        label: isEn ? ('MCP · ' + activeCount + ' running') : ('MCP · ' + activeCount + ' 项运行中'),
      };
    }

    var latest = tasks[0];
    if (!latest) return { tone: 'idle', label: 'Bot Studio · MCP' };
    if (latest.status === 'failed') {
      return { tone: 'failed', label: isEn ? 'MCP · Has failures' : 'MCP · 有失败项' };
    }
    if (latest.status === 'unknown' || latest.status === 'canceled') {
      return { tone: latest.status, label: isEn ? 'MCP · Check status' : 'MCP · 待核对' };
    }
    return { tone: 'completed', label: isEn ? 'MCP · Completed' : 'MCP · 已完成' };
  }

  function bindPointerDrag(handleEl, options) {
    if (!handleEl || typeof handleEl.addEventListener !== 'function') return function () {};
    var bridge = options.bridge;
    var onTap = options.onTap;
    var shouldIgnore = options.shouldIgnore;

    var tracking = null;

    function onPointerDown(ev) {
      if (ev.button !== undefined && ev.button !== 0) return;
      if (typeof shouldIgnore === 'function' && shouldIgnore(ev.target)) return;
      tracking = {
        pointerId: ev.pointerId,
        startX: ev.screenX,
        startY: ev.screenY,
        lastX: ev.screenX,
        lastY: ev.screenY,
        moved: false,
      };
      if (typeof handleEl.setPointerCapture === 'function' && ev.pointerId !== undefined) {
        try { handleEl.setPointerCapture(ev.pointerId); } catch (_) {}
      }
    }

    function onPointerMove(ev) {
      if (!tracking) return;
      if (tracking.pointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== tracking.pointerId) return;
      var totalDx = ev.screenX - tracking.startX;
      var totalDy = ev.screenY - tracking.startY;
      if (!tracking.moved) {
        if (Math.hypot(totalDx, totalDy) < DRAG_THRESHOLD_PX) return;
        tracking.moved = true;
      }
      var stepDx = ev.screenX - tracking.lastX;
      var stepDy = ev.screenY - tracking.lastY;
      tracking.lastX = ev.screenX;
      tracking.lastY = ev.screenY;
      if ((stepDx !== 0 || stepDy !== 0) && bridge && typeof bridge.move === 'function') {
        bridge.move(stepDx, stepDy, 'move');
      }
    }

    function finishPointer(ev, canceled) {
      if (!tracking) return;
      if (tracking.pointerId !== undefined && ev && ev.pointerId !== undefined && ev.pointerId !== tracking.pointerId) return;
      var wasMoved = tracking.moved;
      if (typeof handleEl.releasePointerCapture === 'function' && tracking.pointerId !== undefined) {
        try { handleEl.releasePointerCapture(tracking.pointerId); } catch (_) {}
      }
      tracking = null;
      if (wasMoved) {
        if (bridge && typeof bridge.move === 'function') {
          bridge.move(0, 0, 'end');
        }
      } else if (!canceled && typeof onTap === 'function') {
        onTap(ev);
      }
    }

    function onPointerUp(ev) { finishPointer(ev, false); }
    function onPointerCancel(ev) { finishPointer(ev, true); }

    handleEl.addEventListener('pointerdown', onPointerDown);
    handleEl.addEventListener('pointermove', onPointerMove);
    handleEl.addEventListener('pointerup', onPointerUp);
    handleEl.addEventListener('pointercancel', onPointerCancel);

    return function cleanup() {
      handleEl.removeEventListener('pointerdown', onPointerDown);
      handleEl.removeEventListener('pointermove', onPointerMove);
      handleEl.removeEventListener('pointerup', onPointerUp);
      handleEl.removeEventListener('pointercancel', onPointerCancel);
    };
  }

  function init(options) {
    var opts = options || {};
    var doc = opts.document || (root && root.document) || null;
    var bridge = opts.bridge || (root && root.mcpHud) || null;
    if (!doc) return null;

    var state = {
      expanded: false,
      pinned: true,
      theme: 'system',
      language: 'zh-CN',
      activeCount: 0,
      tasks: [],
      expandedTaskIds: {},
      cancelingIds: {},
    };

    try {
      if (root && root.location && root.location.search && typeof URLSearchParams === 'function') {
        var params = new URLSearchParams(root.location.search);
        var qLang = params.get('uiLanguage');
        var qTheme = params.get('theme');
        if (qLang) state.language = qLang.toLowerCase().indexOf('en') === 0 ? 'en' : 'zh-CN';
        if (qTheme) state.theme = qTheme;
      }
    } catch (_) {}

    var badgeEl = doc.getElementById('hud-badge');
    var badgeDotEl = doc.getElementById('hud-badge-dot');
    var badgeLabelEl = doc.getElementById('hud-badge-label');
    var badgeHideEl = doc.getElementById('hud-badge-hide');
    var panelEl = doc.getElementById('hud-panel');
    var headerEl = doc.getElementById('hud-panel-header');
    var panelTitleEl = doc.getElementById('hud-panel-title');
    var activePillEl = doc.getElementById('hud-active-pill');
    var pinBtnEl = doc.getElementById('hud-btn-pin');
    var collapseBtnEl = doc.getElementById('hud-btn-collapse');
    var hideBtnEl = doc.getElementById('hud-btn-hide');
    var taskListEl = doc.getElementById('hud-task-list');
    var footerHintEl = doc.getElementById('hud-footer-hint');
    var openMainBtnEl = doc.getElementById('hud-btn-open-main');

    var cleanups = [];
    var tickTimer = null;

    function isEn() {
      return String(state.language || '').toLowerCase().indexOf('en') === 0;
    }

    function applyThemeAndLocale() {
      var en = isEn();
      if (doc.documentElement) {
        doc.documentElement.lang = en ? 'en' : 'zh-CN';
        doc.documentElement.setAttribute('data-theme', state.theme || 'system');
      }
      if (panelTitleEl) panelTitleEl.textContent = en ? 'External MCP Activity' : '外部 MCP 协同动态';
      if (footerHintEl) footerHintEl.textContent = en ? 'Live external MCP telemetry' : '支持跨桌面感知外部调用动态';
      if (openMainBtnEl) openMainBtnEl.textContent = en ? 'Open Bot Studio' : '打开 Bot Studio';
      if (collapseBtnEl) {
        var colLabel = en ? 'Collapse panel' : '收起面板';
        collapseBtnEl.title = colLabel;
        collapseBtnEl.setAttribute('aria-label', colLabel);
      }
      if (hideBtnEl) {
        var hideLabel = en ? 'Hide floating badge' : '隐藏悬浮标志';
        hideBtnEl.title = hideLabel;
        hideBtnEl.setAttribute('aria-label', hideLabel);
      }
      if (badgeHideEl) {
        var bHideLabel = en ? 'Hide floating badge' : '隐藏悬浮标志';
        badgeHideEl.title = bHideLabel;
        badgeHideEl.setAttribute('aria-label', bHideLabel);
      }
      if (badgeEl) {
        badgeEl.setAttribute('aria-label', en ? 'Expand External MCP Activity' : '展开外部 MCP 协同动态');
      }
    }

    function syncLiveTicker() {
      var hasTimedActivity = state.tasks.some(function (item) {
        return Boolean(item && ACTIVE_STATUSES[item.status] && !isAwaitingReview(item));
      });
      var shouldTick = state.expanded && state.activeCount > 0 && hasTimedActivity;
      if (shouldTick && !tickTimer) {
        tickTimer = setInterval(function () {
          renderTasks();
        }, 1000);
      } else if (!shouldTick && tickTimer) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
    }

    function renderTasks() {
      if (!taskListEl) return;
      clearChildren(taskListEl);
      var en = isEn();
      var tasks = state.tasks;

      if (!tasks.length) {
        var empty = el(doc, 'div', 'hud-empty-state');
        empty.appendChild(el(doc, 'div', 'hud-empty-title', en ? 'No external MCP calls yet' : '暂无外部 MCP 调用动态'));
        empty.appendChild(el(
          doc,
          'div',
          'hud-empty-desc',
          en
            ? 'Calls from Antigravity, Codex, Claude, or CLI will appear here automatically.'
            : '当 Antigravity、Codex、Claude 等外部客户端调用 Bot Studio 时将在此实时呈现。'
        ));
        taskListEl.appendChild(empty);
        return;
      }

      var now = Date.now();
      tasks.forEach(function (item, idx) {
        var awaitingReview = isAwaitingReview(item);
        var card = el(doc, 'article', 'hud-task-card');
        card.setAttribute('role', 'listitem');
        card.dataset.taskId = item.id;
        card.dataset.status = item.status;
        if (awaitingReview) card.dataset.reviewState = 'awaiting-review';

        var top = el(doc, 'div', 'hud-task-top');
        var botBtn = el(doc, 'button', 'hud-bot-btn', item.botName || item.botId || 'Bot');
        botBtn.type = 'button';
        botBtn.title = en ? ('Switch to Bot "' + item.botName + '"') : ('定位到 Bot「' + item.botName + '」');
        botBtn.addEventListener('click', function () {
          if (bridge && typeof bridge.focusBot === 'function' && item.botId) {
            bridge.focusBot(item.botId);
          } else if (bridge && typeof bridge.openMain === 'function') {
            bridge.openMain(item.botId);
          }
        });

        var badges = el(doc, 'div', 'hud-task-badges');
        var toolCount = item.activity && Number.isFinite(item.activity.toolCount) ? item.activity.toolCount : 0;
        var isDetailOpen = state.expandedTaskIds[item.id] !== undefined
          ? Boolean(state.expandedTaskIds[item.id])
          : (idx === 0 && Boolean(ACTIVE_STATUSES[item.status]));

        var toggleDetail = function () {
          state.expandedTaskIds[item.id] = !isDetailOpen;
          renderTasks();
        };

        var toolChip = el(doc, 'button', 'hud-tool-chip', en ? (toolCount + ' tools') : (toolCount + ' 工具'));
        toolChip.type = 'button';
        toolChip.title = en ? 'Toggle tool steps' : '展开或收起工具步骤';
        toolChip.addEventListener('click', toggleDetail);
        badges.appendChild(toolChip);

        var meta = statusMeta(item.status, en);
        if (awaitingReview) {
          meta = { label: en ? 'Needs review' : '待核对', tone: 'unknown' };
        }
        var statusBtn = el(doc, 'button', 'hud-status-pill');
        statusBtn.type = 'button';
        statusBtn.dataset.tone = meta.tone;
        statusBtn.setAttribute('aria-expanded', isDetailOpen ? 'true' : 'false');
        statusBtn.appendChild(el(doc, 'span', 'hud-status-pill-dot'));
        statusBtn.appendChild(el(doc, 'span', '', meta.label));
        statusBtn.addEventListener('click', toggleDetail);
        badges.appendChild(statusBtn);

        top.appendChild(botBtn);
        top.appendChild(badges);
        card.appendChild(top);

        if (item.preview) {
          card.appendChild(el(doc, 'p', 'hud-task-preview', item.preview));
        }

        if (awaitingReview) {
          card.appendChild(el(doc, 'p', 'hud-review-note', en ? 'Not started yet' : '尚未启动'));
        }

        if (isDetailOpen) {
          var detail = el(doc, 'div', 'hud-task-detail');
          var detailMeta = el(doc, 'div', 'hud-detail-meta');
          detailMeta.appendChild(el(doc, 'span', 'hud-detail-id', (en ? 'ID: ' : '任务：') + item.id));

          var endTs = ACTIVE_STATUSES[item.status] && !awaitingReview
            ? now
            : (Number.isFinite(item.updatedAt) ? item.updatedAt : now);
          var elapsed = Number.isFinite(item.createdAt) && endTs >= item.createdAt
            ? formatDurationMs(endTs - item.createdAt, en)
            : '';
          if (elapsed && !awaitingReview) {
            detailMeta.appendChild(el(doc, 'span', '', (en ? 'Elapsed: ' : '耗时：') + elapsed));
          }
          detail.appendChild(detailMeta);

          var provenanceText = provenanceDetail(item, en);
          if (provenanceText) {
            detail.appendChild(el(doc, 'div', 'hud-detail-provenance', provenanceText));
          }

          if (item.errorCode) {
            detail.appendChild(el(doc, 'div', 'hud-detail-error', (en ? 'Error: ' : '错误码：') + item.errorCode));
          }

          var steps = item.activity && Array.isArray(item.activity.steps)
            ? item.activity.steps.slice(-5)
            : [];
          if (steps.length) {
            var stepList = el(doc, 'div', 'hud-step-list');
            steps.forEach(function (step) {
              var sRow = el(doc, 'div', 'hud-step-row');
              var sDot = el(doc, 'span', 'hud-step-dot');
              sDot.dataset.status = awaitingReview && step.status === 'running'
                ? 'unknown'
                : (step.status || 'running');
              sRow.appendChild(sDot);
              sRow.appendChild(el(doc, 'span', 'hud-step-label', step.label || step.name || 'tool'));
              sRow.appendChild(el(doc, 'span', 'hud-step-summary', step.summary || ''));
              var stepDur = formatDurationMs(step.durationMs, en);
              if (stepDur) {
                sRow.appendChild(el(doc, 'span', 'hud-step-dur', stepDur));
              }
              stepList.appendChild(sRow);
            });
            detail.appendChild(stepList);
          }

          if (ACTIVE_STATUSES[item.status]) {
            var actRow = el(doc, 'div', 'hud-detail-actions');
            var cancelBtn = el(doc, 'button', 'hud-cancel-btn', en ? 'Cancel task' : '取消任务');
            cancelBtn.type = 'button';
            cancelBtn.disabled = Boolean(state.cancelingIds[item.id]);
            cancelBtn.addEventListener('click', function () {
              if (!bridge || typeof bridge.cancelTask !== 'function') return;
              state.cancelingIds[item.id] = true;
              renderTasks();
              Promise.resolve(bridge.cancelTask(item.id)).finally(function () {
                delete state.cancelingIds[item.id];
                renderTasks();
              });
            });
            actRow.appendChild(cancelBtn);
            detail.appendChild(actRow);
          }

          card.appendChild(detail);
        }

        taskListEl.appendChild(card);
      });
    }

    function render() {
      applyThemeAndLocale();
      var en = isEn();
      var summary = computeBadgeSummary(state, en);

      if (doc.body) {
        doc.body.dataset.expanded = state.expanded ? 'true' : 'false';
        doc.body.dataset.tone = summary.tone;
      }
      if (badgeEl) {
        badgeEl.setAttribute('aria-expanded', state.expanded ? 'true' : 'false');
      }
      if (badgeDotEl) {
        badgeDotEl.dataset.tone = summary.tone;
      }
      if (badgeLabelEl) {
        badgeLabelEl.textContent = summary.label;
      }
      if (panelEl) {
        panelEl.hidden = !state.expanded;
      }
      if (activePillEl) {
        if (state.activeCount > 0) {
          activePillEl.hidden = false;
          var awaitingReviewCount = state.tasks.filter(isAwaitingReview).length;
          activePillEl.dataset.tone = awaitingReviewCount > 0 ? 'unknown' : 'running';
          if (awaitingReviewCount > 0 && awaitingReviewCount >= state.activeCount) {
            activePillEl.textContent = en
              ? (state.activeCount + (state.activeCount === 1 ? ' needs review' : ' need review'))
              : (state.activeCount + ' 项待核对');
          } else if (awaitingReviewCount > 0) {
            activePillEl.textContent = en
              ? (state.activeCount + ' active · needs review')
              : (state.activeCount + ' 项活动 · 待核对');
          } else {
            activePillEl.textContent = en
              ? (state.activeCount + ' active')
              : (state.activeCount + ' 项进行中');
          }
        } else {
          activePillEl.hidden = true;
        }
      }
      if (pinBtnEl) {
        pinBtnEl.setAttribute('aria-pressed', state.pinned ? 'true' : 'false');
        pinBtnEl.textContent = state.pinned
          ? (en ? 'Pinned' : '已固定')
          : (en ? 'Pin' : '固定');
      }

      if (state.expanded) {
        renderTasks();
      }
      syncLiveTicker();
    }

    function applyPayload(payload) {
      if (!payload || typeof payload !== 'object') return;
      if (typeof payload.expanded === 'boolean') state.expanded = payload.expanded;
      if (typeof payload.pinned === 'boolean') state.pinned = payload.pinned;
      if (typeof payload.theme === 'string' && payload.theme) state.theme = payload.theme;
      if (typeof payload.language === 'string' && payload.language) state.language = payload.language;
      if (Array.isArray(payload.tasks)) state.tasks = payload.tasks;
      if (Number.isFinite(payload.activeCount)) {
        state.activeCount = payload.activeCount;
      } else {
        state.activeCount = state.tasks.filter(function (t) {
          return Boolean(t && ACTIVE_STATUSES[t.status]);
        }).length;
      }
      render();
    }

    if (badgeEl) {
      cleanups.push(bindPointerDrag(badgeEl, {
        bridge: bridge,
        onTap: function () {
          if (bridge && typeof bridge.setExpanded === 'function') {
            bridge.setExpanded(true);
          } else {
            state.expanded = true;
            render();
          }
        },
      }));
      var onBadgeKeydown = function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          if (bridge && typeof bridge.setExpanded === 'function') {
            bridge.setExpanded(true);
          }
        }
      };
      badgeEl.addEventListener('keydown', onBadgeKeydown);
      cleanups.push(function () { badgeEl.removeEventListener('keydown', onBadgeKeydown); });
    }

    if (badgeHideEl) {
      var onBadgeHide = function (ev) {
        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
        if (bridge && typeof bridge.hide === 'function') bridge.hide();
      };
      badgeHideEl.addEventListener('click', onBadgeHide);
      cleanups.push(function () { badgeHideEl.removeEventListener('click', onBadgeHide); });
    }

    if (headerEl) {
      cleanups.push(bindPointerDrag(headerEl, {
        bridge: bridge,
        shouldIgnore: function (target) {
          return Boolean(target && typeof target.closest === 'function' && target.closest('button'));
        },
      }));
    }

    if (pinBtnEl) {
      var onPinClick = function () {
        var next = !state.pinned;
        if (bridge && typeof bridge.setPinned === 'function') {
          bridge.setPinned(next);
        } else {
          state.pinned = next;
          render();
        }
      };
      pinBtnEl.addEventListener('click', onPinClick);
      cleanups.push(function () { pinBtnEl.removeEventListener('click', onPinClick); });
    }

    if (collapseBtnEl) {
      var onCollapseClick = function () {
        if (bridge && typeof bridge.setExpanded === 'function') {
          bridge.setExpanded(false);
        } else {
          state.expanded = false;
          render();
        }
      };
      collapseBtnEl.addEventListener('click', onCollapseClick);
      cleanups.push(function () { collapseBtnEl.removeEventListener('click', onCollapseClick); });
    }

    if (hideBtnEl) {
      var onHideClick = function () {
        if (bridge && typeof bridge.hide === 'function') bridge.hide();
      };
      hideBtnEl.addEventListener('click', onHideClick);
      cleanups.push(function () { hideBtnEl.removeEventListener('click', onHideClick); });
    }

    if (openMainBtnEl) {
      var onOpenMain = function () {
        if (bridge && typeof bridge.openMain === 'function') bridge.openMain();
      };
      openMainBtnEl.addEventListener('click', onOpenMain);
      cleanups.push(function () { openMainBtnEl.removeEventListener('click', onOpenMain); });
    }

    if (bridge && typeof bridge.onUpdate === 'function') {
      var unsub = bridge.onUpdate(function (payload) {
        applyPayload(payload);
      });
      if (typeof unsub === 'function') cleanups.push(unsub);
    }

    render();

    if (bridge && typeof bridge.state === 'function') {
      Promise.resolve(bridge.state()).then(function (initial) {
        applyPayload(initial);
      }).catch(function () {});
    }

    return {
      applyPayload: applyPayload,
      getState: function () { return state; },
      destroy: function () {
        if (tickTimer) {
          clearInterval(tickTimer);
          tickTimer = null;
        }
        while (cleanups.length) {
          try { cleanups.pop()(); } catch (_) {}
        }
      },
    };
  }

  return {
    DRAG_THRESHOLD_PX: DRAG_THRESHOLD_PX,
    statusMeta: statusMeta,
    provenanceLabel: provenanceLabel,
    formatDurationMs: formatDurationMs,
    computeBadgeSummary: computeBadgeSummary,
    init: init,
  };
});
