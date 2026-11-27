(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.OpenBotFeedbackProposals = api;
    if (typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
      try { root.dispatchEvent(new root.CustomEvent('openbot-feedback-proposals-ready', { detail: api })); } catch (_) {}
    }
    if (typeof root.document === 'object' && root.document && root.grokbot &&
        typeof root.grokbot.feedbackProposalsList === 'function' && !root.__OPENBOT_FEEDBACK_PROPOSALS_NO_AUTO__) {
      if (root.document.readyState === 'loading') {
        root.document.addEventListener('DOMContentLoaded', function () { api.init({ bridge: root.grokbot }); }, { once: true });
      } else {
        api.init({ bridge: root.grokbot });
      }
    }
  }
})(typeof window === 'object' ? window : null, function (root) {
  'use strict';

  var RAIL_BTN_ID = 'btn-rail-feedback-proposals';
  var DIALOG_ID = 'feedback-proposals-dialog';
  var activeController = null;

  var STATUS_META = {
    pending_review: { zh: '待审阅', en: 'Pending Review', tone: 'warn' },
    dispatching: { zh: 'L1 执行中', en: 'Running L1', tone: 'warn' },
    awaiting_acceptance: { zh: '待人工采纳', en: 'Awaiting L1 Accept', tone: 'ok' },
    needs_user: { zh: '待处理', en: 'Needs Attention', tone: 'warn' },
    accepted: { zh: '已采纳', en: 'Accepted', tone: 'ok' },
    rejected: { zh: '已驳回', en: 'Rejected', tone: 'neutral' },
    failed: { zh: '执行失败', en: 'Failed', tone: 'danger' },
    unknown: { zh: '结果待核查', en: 'Outcome Unknown', tone: 'danger' },
  };

  function defaultTr(zh, en) {
    if (root && root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function') {
      return root.OpenBotI18n.t(zh, en);
    }
    var lang = root && root.document && root.document.documentElement ? root.document.documentElement.lang : '';
    return String(lang || '').toLowerCase().indexOf('en') === 0 ? en : zh;
  }

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatTime(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch (_) {
      return '';
    }
  }

  function normalizeError(err, fallbackMsg, tr) {
    var list = Array.isArray(err?.solutions) && err.solutions.length ? err.solutions
      : Array.isArray(err?.remediationOptions) && err.remediationOptions.length ? err.remediationOptions
      : [
          { id: 'refresh', title: tr('刷新提案状态并核对工作树后重试', 'Refresh proposal state and retry'), detail: tr('检查当前隔离工作树租约与修订版本号。', 'Verify lease and revision before retrying.') },
          { id: 'switch', title: tr('更换可用执行 Bot 或人工处理', 'Switch executor Bot or handle manually'), detail: tr('可改派其他已配置执行 Bot，或直接查看目录确认改动。', 'Pick another configured Bot or inspect the directory directly.') },
        ];
    return {
      code: String(err?.code || 'PROPOSAL_ERROR'),
      message: String(err?.message || fallbackMsg || tr('操作未完成，请核查后重试。', 'Operation failed.')),
      solutions: list,
    };
  }

  function create(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var doc = opts.document || (root && root.document) || null;
    var bridge = opts.bridge || (root && root.grokbot) || null;
    var tr = typeof opts.tr === 'function' ? opts.tr : defaultTr;
    var onToast = typeof opts.onToast === 'function' ? opts.onToast : function () {};

    var state = {
      proposals: [],
      counts: { total: 0, pending: 0, pendingReview: 0, awaitingAcceptance: 0, needsUser: 0, active: 0, accepted: 0, rejected: 0, failed: 0, unknown: 0 },
      projects: [],
      goalWorkers: [],
      goalSupervisors: [],
      filter: 'pending',
      selectedId: null,
      loading: false,
      busy: false,
      error: null,
      drafts: Object.create(null),
      destroyed: false,
    };

    var railBtn = null;
    var railBadge = null;
    var dialog = null;
    var filterBar = null;
    var listPane = null;
    var detailPane = null;
    var statusNotice = null;
    var unsub = null;
    var keyHandler = null;

    function filteredProposals() {
      if (state.filter === 'all') return state.proposals;
      if (state.filter === 'accepted') return state.proposals.filter(function (p) { return p.status === 'accepted'; });
      if (state.filter === 'rejected') return state.proposals.filter(function (p) { return p.status === 'rejected'; });
      return state.proposals.filter(function (p) {
        return ['pending_review', 'awaiting_acceptance', 'needs_user', 'dispatching', 'unknown', 'failed'].includes(p.status);
      });
    }

    function selectedProposal() {
      var list = filteredProposals();
      var found = list.find(function (p) { return p.id === state.selectedId; });
      return found || list[0] || null;
    }

    function draftFor(proposal) {
      if (!state.drafts[proposal.id]) {
        state.drafts[proposal.id] = {
          projectId: proposal.projectId || (state.projects[0] ? state.projects[0].id : ''),
          workerBotId: proposal.workerBotId || (state.goalWorkers[0] ? state.goalWorkers[0].id : ''),
          supervisorBotId: proposal.supervisorBotId || '',
          decisionNote: '',
        };
      }
      var d = state.drafts[proposal.id];
      if (!d.projectId && state.projects[0]) d.projectId = state.projects[0].id;
      if (!d.workerBotId && state.goalWorkers[0]) d.workerBotId = state.goalWorkers[0].id;
      return d;
    }

    function ensureRailButton() {
      if (!doc || !doc.body) return null;
      var existing = doc.getElementById(RAIL_BTN_ID);
      if (existing) {
        railBtn = existing;
        railBadge = existing.querySelector('.ob-fp-rail-badge');
        return railBtn;
      }
      var rail = doc.getElementById('app-rail');
      if (!rail) return null;

      var btn = doc.createElement('button');
      btn.type = 'button';
      btn.id = RAIL_BTN_ID;
      btn.className = 'ob-rail-action';
      btn.setAttribute('aria-haspopup', 'dialog');
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-controls', DIALOG_ID);
      btn.setAttribute('aria-keyshortcuts', 'Alt+Shift+P');
      var label = tr('外部待采纳提案 (⌥⇧P)', 'External Proposals (Alt+Shift+P)');
      btn.setAttribute('aria-label', label);
      btn.title = label;

      var svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'ob-icon');
      svg.setAttribute('width', '16');
      svg.setAttribute('height', '16');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.65');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      var p1 = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      p1.setAttribute('d', 'M4 7.5A2.5 2.5 0 0 1 6.5 5h11A2.5 2.5 0 0 1 20 7.5v9A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5v-9Z');
      var p2 = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      p2.setAttribute('d', 'M4 13h4.5l1.5 2h4l1.5-2H20');
      svg.append(p1, p2);

      var badge = el(doc, 'span', 'ob-fp-rail-badge', '');
      badge.hidden = true;
      badge.setAttribute('aria-hidden', 'true');
      btn.append(svg, badge);
      btn.addEventListener('click', function () { toggle(); });

      var anchor = doc.getElementById('btn-jarvis-attention');
      if (anchor && anchor.parentNode === rail) {
        rail.insertBefore(btn, anchor.nextSibling);
      } else {
        var spacer = rail.querySelector('.ob-rail-spacer');
        if (spacer) rail.insertBefore(btn, spacer);
        else rail.appendChild(btn);
      }
      railBtn = btn;
      railBadge = badge;
      return btn;
    }

    function ensureDialog() {
      if (!doc || !doc.body) return null;
      if (dialog && dialog.isConnected) return dialog;
      var existing = doc.getElementById(DIALOG_ID);
      if (existing) {
        dialog = existing;
        return dialog;
      }

      var dlg = doc.createElement('dialog');
      dlg.id = DIALOG_ID;
      dlg.setAttribute('closedby', 'any');
      dlg.setAttribute('aria-labelledby', 'ob-fp-dialog-title');

      var head = el(doc, 'div', 'ob-fp-head');
      var titleWrap = el(doc, 'div', 'ob-fp-title-wrap');
      var h3 = el(doc, 'h3', 'ob-fp-title', tr('外部待采纳提案', 'External Proposals Inbox'));
      h3.id = 'ob-fp-dialog-title';
      var subtitle = el(doc, 'p', 'ob-fp-subtitle', tr('来自网页反馈入口的提案集中审阅、L1 隔离执行与人工采纳', 'Review, run isolated L1 worktree tasks, and accept or reject external proposals'));
      titleWrap.append(h3, subtitle);

      var headActions = el(doc, 'div', 'ob-fp-head-actions');
      var refreshBtn = el(doc, 'button', 'ob-fp-btn', tr('刷新', 'Refresh'));
      refreshBtn.type = 'button';
      refreshBtn.addEventListener('click', function () { refresh(); });
      var closeBtn = el(doc, 'button', 'ob-fp-btn', tr('关闭', 'Close'));
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', function () { close(); });
      headActions.append(refreshBtn, closeBtn);
      head.append(titleWrap, headActions);

      filterBar = el(doc, 'div', 'ob-fp-filters');
      statusNotice = el(doc, 'div', 'ob-fp-kv', '');
      statusNotice.setAttribute('role', 'status');
      statusNotice.setAttribute('aria-live', 'polite');

      var body = el(doc, 'div', 'ob-fp-body');
      listPane = el(doc, 'div', 'ob-fp-list');
      detailPane = el(doc, 'div', 'ob-fp-detail');
      body.append(listPane, detailPane);

      dlg.append(head, filterBar, body);
      dlg.addEventListener('close', function () {
        if (railBtn) railBtn.setAttribute('aria-expanded', 'false');
      });
      doc.body.appendChild(dlg);
      dialog = dlg;
      return dlg;
    }

    function updateRailBadge() {
      ensureRailButton();
      if (!railBadge) return;
      var pending = Number(state.counts?.pending || 0);
      if (pending > 0) {
        railBadge.textContent = pending > 99 ? '99+' : String(pending);
        railBadge.hidden = false;
      } else {
        railBadge.textContent = '';
        railBadge.hidden = true;
      }
    }

    function renderFilters() {
      if (!filterBar) return;
      filterBar.replaceChildren();
      var defs = [
        { id: 'pending', label: tr('待处理', 'Actionable') + ' (' + (state.counts.pending || 0) + ')' },
        { id: 'all', label: tr('全部', 'All') + ' (' + (state.counts.total || 0) + ')' },
        { id: 'accepted', label: tr('已采纳', 'Accepted') + ' (' + (state.counts.accepted || 0) + ')' },
        { id: 'rejected', label: tr('已驳回', 'Rejected') + ' (' + (state.counts.rejected || 0) + ')' },
      ];
      defs.forEach(function (f) {
        var b = el(doc, 'button', 'ob-fp-pill-btn', f.label);
        b.type = 'button';
        b.setAttribute('aria-pressed', state.filter === f.id ? 'true' : 'false');
        b.addEventListener('click', function () {
          state.filter = f.id;
          renderDialog();
        });
        filterBar.appendChild(b);
      });
      if (statusNotice) {
        statusNotice.style.marginLeft = 'auto';
        filterBar.appendChild(statusNotice);
      }
    }

    function renderList(list, activeItem) {
      if (!listPane) return;
      listPane.replaceChildren();
      if (!list.length) {
        listPane.appendChild(el(doc, 'div', 'ob-fp-empty', state.loading ? tr('正在读取提案…', 'Loading proposals…') : tr('当前筛选下暂无外部提案。', 'No external proposals in this view.')));
        return;
      }
      list.forEach(function (item) {
        var meta = STATUS_META[item.status] || STATUS_META.unknown;
        var card = el(doc, 'button', 'ob-fp-item');
        card.type = 'button';
        card.dataset.proposalId = item.id;
        card.setAttribute('aria-current', activeItem && activeItem.id === item.id ? 'true' : 'false');
        card.addEventListener('click', function () {
          state.selectedId = item.id;
          state.error = null;
          renderDialog();
        });

        var top = el(doc, 'div', 'ob-fp-item-top');
        var channelText = (item.channel === 'user' ? tr('用户', 'User') : tr('同事', 'Colleague')) + ' · ' + item.appId;
        top.appendChild(el(doc, 'span', '', channelText));
        var badge = el(doc, 'span', 'ob-fp-badge', tr(meta.zh, meta.en));
        badge.dataset.tone = meta.tone;
        top.appendChild(badge);

        card.appendChild(top);
        card.appendChild(el(doc, 'div', 'ob-fp-item-title', item.title));
        card.appendChild(el(doc, 'div', 'ob-fp-item-meta', (item.reporterName || tr('匿名', 'Anonymous')) + ' · ' + formatTime(item.updatedAt)));
        listPane.appendChild(card);
      });
    }

    function renderDetail(item) {
      if (!detailPane) return;
      detailPane.replaceChildren();

      if (state.error) {
        var errBox = el(doc, 'div', 'ob-fp-error');
        errBox.appendChild(el(doc, 'strong', '', state.error.code + ': ' + state.error.message));
        var ul = el(doc, 'ul', 'ob-fp-solutions');
        (state.error.solutions || []).forEach(function (sol) {
          ul.appendChild(el(doc, 'li', '', sol.title + (sol.detail ? ' — ' + sol.detail : '')));
        });
        errBox.appendChild(ul);
        detailPane.appendChild(errBox);
      }

      if (!item) {
        detailPane.appendChild(el(doc, 'div', 'ob-fp-empty', tr('请从左侧选择一条外部意见提案查看详情与审批操作。', 'Select an external proposal on the left to review and act.')));
        return;
      }

      var meta = STATUS_META[item.status] || STATUS_META.unknown;
      var infoSec = el(doc, 'section', 'ob-fp-section');
      var topRow = el(doc, 'div', 'ob-fp-item-top');
      topRow.appendChild(el(doc, 'span', '', item.id + ' · ' + item.source + ' (rev ' + item.revision + ')'));
      var statusBadge = el(doc, 'span', 'ob-fp-badge', tr(meta.zh, meta.en));
      statusBadge.dataset.tone = meta.tone;
      topRow.appendChild(statusBadge);
      infoSec.appendChild(topRow);
      infoSec.appendChild(el(doc, 'h4', '', item.title));
      infoSec.appendChild(el(doc, 'p', 'ob-fp-desc', item.description));
      infoSec.appendChild(el(doc, 'p', 'ob-fp-kv', tr('提交人：', 'Reporter: ') + item.reporterName + ' · ' + tr('应用：', 'App: ') + item.appId + ' · ' + tr('分类：', 'Category: ') + item.category));
      if (item.routePath || item.pageUrl) {
        infoSec.appendChild(el(doc, 'p', 'ob-fp-kv', tr('页面上下文：', 'Page context: ') + (item.routePath || item.pageUrl) + (item.viewport ? ' (' + item.viewport + ')' : '')));
      }
      if (Array.isArray(item.allowedPaths) && item.allowedPaths.length) {
        infoSec.appendChild(el(doc, 'p', 'ob-fp-kv', tr('允许路径约束：', 'Allowed paths: ') + item.allowedPaths.join(', ')));
      }
      if (item.escalationReceipt) {
        var escMsg = item.escalationReceipt.ok
          ? tr('已推送人工通知（通道数 ' + item.escalationReceipt.deliveredCount + '）', 'Escalation sent (' + item.escalationReceipt.deliveredCount + ' channel(s))')
          : tr('外部通知状态：', 'Escalation status: ') + (item.escalationReceipt.code || 'skipped');
        infoSec.appendChild(el(doc, 'p', 'ob-fp-kv', escMsg));
      }
      detailPane.appendChild(infoSec);

      if (item.leaseId || item.worktreeBranch || item.diffSummary || item.errorMessage) {
        var l1Sec = el(doc, 'section', 'ob-fp-section');
        l1Sec.appendChild(el(doc, 'h4', '', tr('隔离工作树执行回执 (L1)', 'Isolated Worktree Execution Receipt (L1)')));
        if (item.worktreeBranch) l1Sec.appendChild(el(doc, 'p', 'ob-fp-kv', tr('隔离分支：', 'Branch: ') + item.worktreeBranch + (item.commitSha ? ' (' + item.commitSha.slice(0, 8) + ')' : '')));
        if (item.worktreeDisplayPath) l1Sec.appendChild(el(doc, 'p', 'ob-fp-kv', tr('工作树：', 'Worktree: ') + item.worktreeDisplayPath));
        if (Array.isArray(item.changedFiles) && item.changedFiles.length) l1Sec.appendChild(el(doc, 'p', 'ob-fp-kv', tr('改动文件：', 'Changed files: ') + item.changedFiles.join(', ')));
        if (item.diffSummary) l1Sec.appendChild(el(doc, 'p', 'ob-fp-kv', tr('核验摘要：', 'Verifier summary: ') + item.diffSummary));
        if (item.reviewSummary && item.reviewSummary.reason) l1Sec.appendChild(el(doc, 'p', 'ob-fp-kv', tr('复核意见：', 'Review: ') + item.reviewSummary.status + ' · ' + item.reviewSummary.reason));
        if (item.errorMessage) l1Sec.appendChild(el(doc, 'p', 'ob-fp-kv', tr('阻塞/异常：', 'Error: ') + (item.errorCode || '') + ' ' + item.errorMessage));
        detailPane.appendChild(l1Sec);
      }

      if (!['accepted', 'rejected'].includes(item.status)) {
        var draft = draftFor(item);
        var actSec = el(doc, 'section', 'ob-fp-section');
        actSec.appendChild(el(doc, 'h4', '', tr('调度与人工采纳控制 (L1 人工确认)', 'Dispatch & Human Acceptance (L1)')));

        var grid = el(doc, 'div', 'ob-fp-form-grid');
        var projWrap = el(doc, 'label', 'ob-fp-field', tr('绑定目标工程', 'Target Project'));
        var projSel = doc.createElement('select');
        if (!state.projects.length) {
          var noProj = doc.createElement('option');
          noProj.value = draft.projectId || '';
          noProj.textContent = draft.projectId || tr('暂无个人工程（请先在工作区导入）', 'No personal project found');
          projSel.appendChild(noProj);
        } else {
          state.projects.forEach(function (p) {
            var opt = doc.createElement('option');
            opt.value = p.id;
            opt.textContent = p.name + ' (' + p.id.slice(0, 12) + ')';
            projSel.appendChild(opt);
          });
        }
        projSel.value = draft.projectId || '';
        projSel.addEventListener('change', function () { draft.projectId = projSel.value; });
        projWrap.appendChild(projSel);

        var workerWrap = el(doc, 'label', 'ob-fp-field', tr('执行 Bot (Codex / DSH)', 'Worker Bot'));
        var workerSel = doc.createElement('select');
        var autoOpt = doc.createElement('option');
        autoOpt.value = '';
        autoOpt.textContent = tr('默认工程负责人 Bot', 'Default Project Bot');
        workerSel.appendChild(autoOpt);
        state.goalWorkers.forEach(function (w) {
          var opt = doc.createElement('option');
          opt.value = w.id;
          opt.textContent = w.name + (w.kind ? ' [' + w.kind.toUpperCase() + ']' : '');
          workerSel.appendChild(opt);
        });
        workerSel.value = draft.workerBotId || '';
        workerSel.addEventListener('change', function () { draft.workerBotId = workerSel.value; });
        workerWrap.appendChild(workerSel);

        var noteWrap = el(doc, 'label', 'ob-fp-field', tr('审批备注 / 提交说明（可选）', 'Decision Note / Commit Message'));
        var noteInput = doc.createElement('input');
        noteInput.type = 'text';
        noteInput.value = draft.decisionNote || '';
        noteInput.placeholder = tr('如：同意按隔离改动提交，或填写驳回理由', 'Optional commit message or rejection reason');
        noteInput.addEventListener('input', function () { draft.decisionNote = noteInput.value; });
        noteWrap.appendChild(noteInput);

        grid.append(projWrap, workerWrap, noteWrap);
        actSec.appendChild(grid);

        var btnRow = el(doc, 'div', 'ob-fp-actions');
        if (item.status !== 'dispatching') {
          var dispatchBtn = el(doc, 'button', 'ob-fp-btn ob-fp-btn-primary', tr('派发到隔离工作树执行 (L1)', 'Dispatch to Isolated Worktree (L1)'));
          dispatchBtn.type = 'button';
          dispatchBtn.disabled = state.busy || !draft.projectId;
          dispatchBtn.addEventListener('click', function () {
            runAction('feedbackProposalsDispatchL1', {
              id: item.id,
              expectedRevision: item.revision,
              projectId: draft.projectId,
              workerBotId: draft.workerBotId || null,
              humanConfirmed: true,
            }, tr('L1 隔离执行处理完毕', 'L1 dispatch settled'));
          });
          btnRow.appendChild(dispatchBtn);
        }

        var acceptBtn = el(doc, 'button', 'ob-fp-btn', tr('确认采纳提案', 'Accept Proposal'));
        acceptBtn.type = 'button';
        acceptBtn.disabled = state.busy;
        acceptBtn.addEventListener('click', function () {
          runAction('feedbackProposalsAccept', {
            id: item.id,
            expectedRevision: item.revision,
            note: draft.decisionNote || '',
            commitMessage: draft.decisionNote || '',
            humanConfirmed: true,
          }, tr('已人工确认采纳提案', 'Proposal accepted'));
        });
        btnRow.appendChild(acceptBtn);

        var rejectBtn = el(doc, 'button', 'ob-fp-btn ob-fp-btn-danger', tr('驳回提案', 'Reject Proposal'));
        rejectBtn.type = 'button';
        rejectBtn.disabled = state.busy;
        rejectBtn.addEventListener('click', function () {
          runAction('feedbackProposalsReject', {
            id: item.id,
            expectedRevision: item.revision,
            reason: draft.decisionNote || tr('开发者暂不采纳', 'Declined by developer'),
            discardWorktree: true,
            humanConfirmed: true,
          }, tr('已驳回该外部提案', 'Proposal rejected'));
        });
        btnRow.appendChild(rejectBtn);

        actSec.appendChild(btnRow);
        detailPane.appendChild(actSec);
      }

      if (Array.isArray(item.events) && item.events.length) {
        var evtSec = el(doc, 'section', 'ob-fp-section');
        evtSec.appendChild(el(doc, 'h4', '', tr('提案审计轨迹', 'Audit Timeline')));
        var list = el(doc, 'div', 'ob-fp-events');
        item.events.forEach(function (evt) {
          list.appendChild(el(doc, 'div', 'ob-fp-event-row', formatTime(evt.ts) + ' · ' + (evt.actor || 'system') + ' — ' + evt.message));
        });
        evtSec.appendChild(list);
        detailPane.appendChild(evtSec);
      }
    }

    function renderDialog() {
      updateRailBadge();
      if (!dialog) return;
      renderFilters();
      var list = filteredProposals();
      var active = selectedProposal();
      if (active) state.selectedId = active.id;
      renderList(list, active);
      renderDetail(active);
    }

    async function refresh() {
      if (state.destroyed || !bridge || typeof bridge.feedbackProposalsList !== 'function') return null;
      state.loading = true;
      state.error = null;
      if (statusNotice) statusNotice.textContent = tr('正在同步…', 'Syncing…');
      try {
        var res = await bridge.feedbackProposalsList({});
        if (state.destroyed) return null;
        if (!res || res.ok !== true) {
          state.error = normalizeError(res, tr('读取外部待采纳提案失败', 'Failed to list proposals'), tr);
          if (statusNotice) statusNotice.textContent = state.error.message;
          renderDialog();
          return res;
        }
        state.proposals = Array.isArray(res.proposals) ? res.proposals : [];
        state.counts = res.counts || state.counts;
        state.projects = Array.isArray(res.projects) ? res.projects : [];
        state.goalWorkers = Array.isArray(res.goalWorkers) ? res.goalWorkers : [];
        state.goalSupervisors = Array.isArray(res.goalSupervisors) ? res.goalSupervisors : [];
        if (statusNotice) statusNotice.textContent = tr('共 ' + state.counts.total + ' 条 · 待处理 ' + state.counts.pending + ' 条', state.counts.total + ' total · ' + state.counts.pending + ' actionable');
        renderDialog();
        return res;
      } catch (err) {
        state.error = normalizeError(err, tr('读取外部提案失败', 'Failed to load proposals'), tr);
        if (statusNotice) statusNotice.textContent = state.error.message;
        renderDialog();
        return null;
      } finally {
        state.loading = false;
      }
    }

    async function runAction(method, payload, okMsg) {
      if (state.busy || !bridge || typeof bridge[method] !== 'function') return null;
      state.busy = true;
      state.error = null;
      renderDialog();
      try {
        var res = await bridge[method](payload);
        if (!res || res.ok !== true) {
          state.error = normalizeError(res, tr('操作未能完成', 'Action failed'), tr);
          renderDialog();
          return res;
        }
        if (res.proposal?.id) state.selectedId = res.proposal.id;
        onToast(okMsg);
        await refresh();
        return res;
      } catch (err) {
        state.error = normalizeError(err, tr('执行提案操作失败', 'Proposal action failed'), tr);
        renderDialog();
        return null;
      } finally {
        state.busy = false;
        renderDialog();
      }
    }

    function open() {
      ensureRailButton();
      var dlg = ensureDialog();
      if (!dlg) return;
      if (!dlg.open) {
        if (typeof dlg.showModal === 'function') dlg.showModal();
        else dlg.setAttribute('open', '');
      }
      if (railBtn) railBtn.setAttribute('aria-expanded', 'true');
      renderDialog();
      refresh();
    }

    function close() {
      if (dialog && dialog.open) {
        if (typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
      }
      if (railBtn) railBtn.setAttribute('aria-expanded', 'false');
    }

    function toggle() {
      if (dialog && dialog.open) close();
      else open();
    }

    ensureRailButton();
    if (bridge && typeof bridge.onFeedbackProposalsChanged === 'function') {
      unsub = bridge.onFeedbackProposalsChanged(function () {
        refresh();
      });
    }
    if (doc && typeof doc.addEventListener === 'function') {
      keyHandler = function (e) {
        if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && (e.key === 'p' || e.key === 'P' || e.code === 'KeyP')) {
          e.preventDefault();
          toggle();
        }
      };
      doc.addEventListener('keydown', keyHandler);
    }
    refresh();

    function destroy() {
      state.destroyed = true;
      if (typeof unsub === 'function') { try { unsub(); } catch (_) {} }
      if (doc && keyHandler) doc.removeEventListener('keydown', keyHandler);
      if (dialog && dialog.parentNode) dialog.parentNode.removeChild(dialog);
      if (railBtn && railBtn.parentNode) railBtn.parentNode.removeChild(railBtn);
      if (activeController === controller) activeController = null;
    }

    var controller = {
      bridge: bridge,
      open: open,
      close: close,
      toggle: toggle,
      refresh: refresh,
      runAction: runAction,
      getState: function () { return state; },
      destroy: destroy,
    };
    return controller;
  }

  function init(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var nextBridge = opts.bridge || (root && root.grokbot) || null;
    if (activeController && !activeController.getState().destroyed) {
      if (!nextBridge || activeController.bridge === nextBridge) return activeController;
      activeController.destroy();
    }
    activeController = create(opts);
    return activeController;
  }

  return {
    create: create,
    init: init,
    getController: function () { return activeController; },
  };
});
