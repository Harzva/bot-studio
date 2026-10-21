(function (root) {
  'use strict';
  function tr(zh,en){return root.OpenBotI18n?root.OpenBotI18n.t(zh,en):zh;}
  // Compatibility for known system-owned unsupportedReason fields from workspace/meeting services.
  // Unknown and custom reasons remain source data; availability checks keep the original value.
  function reasonLabel(value){
    var copy=[
      ["该Bot的CLI/智能体会话尚未支持工作空间隔离，请选择API Bot。","This Bot’s CLI or agent session does not support space isolation yet. Choose an API Bot."],
      ["远端Bot尚未接通工作空间会话。","Remote Bots do not support space conversations yet."],
      ["会议暂不支持 CLI 或绑定智能体，请选择本机 API Bot。","Meetings do not support CLI or bound agents yet. Choose a local API Bot."],
      ["会议暂不支持远端或节点 Bot，请选择本机 API Bot。","Meetings do not support remote or node Bots yet. Choose a local API Bot."],
      ["会议不支持这个 Harness，请为 Bot 选择 DSH、Pi 或 legacy。","Meetings do not support this runtime. Choose DSH, Pi, or legacy for this Bot."]
    ];
    for(var i=0;i<copy.length;i++)if(value===copy[i][0])return tr(copy[i][0],copy[i][1]);
    return value;
  }
  function countLabel(value,zh,one,many){
    var english=typeof window==='object'&&window.OpenBotI18n&&window.OpenBotI18n.locale==='en';
    return english?new Intl.NumberFormat('en').format(Number(value))+' '+(Number(value)===1?one:(many||one+'s')):value+zh;
  }

  /*
   * The organization chart is a small view on top of the trusted organization
   * projection.  It deliberately owns no organization state and never turns
   * a relationship into a task or an execution status.  The workspace host
   * decides what opening a selected Bot means.
   */
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var state = {
    host: null,
    options: {},
    snapshot: null,
    projection: null,
    projectionError: null,
    selectedId: '',
    collapsed: Object.create(null),
    scroll: null,
    canvas: null,
    edgeLayer: null,
    nodeLayer: null,
    detail: null,
    resizeObserver: null,
    resizeHandler: null,
    drawFrame: 0
  };

  function text(value, fallback) {
    var result = value === undefined || value === null ? '' : String(value);
    return result || (fallback || '');
  }

  function el(tag, className, value) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined && value !== null) node.textContent = String(value);
    return node;
  }

  function svg(tag, attrs) {
    var node = document.createElementNS(SVG_NS, tag);
    Object.keys(attrs || {}).forEach(function (key) { node.setAttribute(key, String(attrs[key])); });
    return node;
  }

  function safeColor(value) {
    return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? String(value) : '#5b8cff';
  }

  function nodeRole(node) {
    if (!node) return 'Bot';
    if (node.kind === 'ceo') return tr('主脑 · 总负责人',"Main Bot · Overall lead");
    if (node.kind === 'leader') return node.isPrimary ? tr('空间负责人 · 主脑兼任',"Space lead · Main Bot") : tr('空间负责人',"Space lead");
    if (node.kind === 'unassigned') return tr('未分配 Bot',"Unassigned Bots");
    return tr('成员 Bot',"Member Bot");
  }

  function modelLine(node) {
    if (!node) return '';
    var parts = [];
    if (node.model) parts.push(node.model);
    if (node.harness) parts.push(node.harness);
    // unsupportedReason belongs to a scoped space entry. Do not present it as
    // a global Bot/offline status on the CEO or unassigned identity card.
    if (node.unsupportedReason && node.spaceId) parts.push(tr('空间入口暂不可用',"Space unavailable"));
    return parts.join(' · ');
  }

  function avatarMarkup(node, size) {
    if (!node || !root.OpenBotAvatars || typeof root.OpenBotAvatars.markup !== 'function') return '';
    return root.OpenBotAvatars.markup(node.avatar, safeColor(node.color), { size: size || 'mini' });
  }

  function avatar(node, size) {
    var holder = el('span', 'org-chart-avatar org-chart-avatar-' + (size || 'member'));
    holder.setAttribute('aria-hidden', 'true');
    var markup = avatarMarkup(node, size === 'ceo' ? 'header' : size === 'leader' ? 'list' : 'mini');
    if (markup) holder.innerHTML = markup;
    else {
      holder.textContent = text(node && node.name, '?').slice(0, 1);
      holder.style.background = safeColor(node && node.color);
    }
    return holder;
  }

  function findNode(nodeId) {
    var projection = state.projection;
    if (!projection || !Array.isArray(projection.nodes)) return null;
    for (var i = 0; i < projection.nodes.length; i++) {
      if (projection.nodes[i].id === nodeId) return projection.nodes[i];
    }
    return null;
  }

  function findSpace(spaceId) {
    var projection = state.projection;
    if (!projection || !Array.isArray(projection.groups)) return null;
    for (var i = 0; i < projection.groups.length; i++) {
      if (projection.groups[i].spaceId === spaceId) return projection.groups[i];
    }
    return null;
  }

  function selectNode(node) {
    if (!node) return;
    state.selectedId = node.id;
    renderSelection();
  }

  function selectedNode() {
    return findNode(state.selectedId);
  }

  function isLinked(node) {
    var selected = selectedNode();
    return !!(selected && node && selected.id !== node.id && selected.botId && selected.botId === node.botId);
  }

  function makeNode(node, variant) {
    var button = el('button', 'org-chart-node org-chart-node-' + (variant || node.kind));
    button.type = 'button';
    button.dataset.nodeId = node.id;
    button.dataset.botId = node.botId || '';
    button.dataset.kind = node.kind || '';
    button.dataset.spaceId = node.spaceId || '';
    var selected = state.selectedId === node.id;
    var linked = isLinked(node);
    button.setAttribute('aria-label', tr('选择 ',"Select ") + text(node.name, 'Bot') + tr('，',', ') + nodeRole(node) + (linked ? tr('，同一 Bot 已在其他空间出现',"; this Bot also appears in other spaces") : ''));
    button.setAttribute('aria-pressed', String(selected));
    if (selected) button.classList.add('is-selected');
    if (linked) { button.classList.add('is-linked'); button.dataset.linkedBot = 'true'; }
    button.appendChild(avatar(node, variant || node.kind));
    var copy = el('span', 'org-chart-node-copy');
    copy.appendChild(el('strong', 'org-chart-node-name', text(node.name, 'Bot')));
    copy.appendChild(el('span', 'org-chart-node-role', nodeRole(node)));
    var meta = modelLine(node);
    if (meta) copy.appendChild(el('span', 'org-chart-node-meta', meta));
    if (node.sharedSpaceCount > 1) copy.appendChild(el('span', 'org-chart-node-shared', tr('跨 ',"Across ") + countLabel(node.sharedSpaceCount,' 个空间','space')));
    button.appendChild(copy);
    button.addEventListener('click', function () { selectNode(node); });
    return button;
  }

  function groupHeader(group) {
    var header = el('header', 'org-chart-group-header');
    var title = el('div', 'org-chart-group-title-wrap');
    title.appendChild(el('h3', 'org-chart-group-title', group.name));
    var count = group.memberCount === 1 ? tr('1 个 Bot',"1 Bot") : String(group.memberCount) + tr(' 个 Bot'," Bots");
    title.appendChild(el('span', 'org-chart-group-meta', count + (group.isPrimaryLed ? tr(' · 主脑兼任'," · Main Bot") : '')));
    if (group.invalidMembership) title.appendChild(el('span', 'org-chart-group-warning', tr('成员关系待修复',"Membership needs repair")));
    header.appendChild(title);
    var collapse = el('button', 'org-chart-collapse', state.collapsed[group.spaceId] ? tr('展开',"Expand") : tr('收起',"Collapse"));
    collapse.type = 'button';
    collapse.dataset.collapseSpaceId = group.spaceId;
    collapse.setAttribute('aria-expanded', String(!state.collapsed[group.spaceId]));
    collapse.setAttribute('aria-label', (state.collapsed[group.spaceId] ? tr('展开',"Expand") : tr('收起',"Collapse")) + tr('空间 ',"Space ") + group.name);
    collapse.addEventListener('click', function (event) {
      event.stopPropagation();
      state.collapsed[group.spaceId] = !state.collapsed[group.spaceId];
      renderChartBody();
    });
    header.appendChild(collapse);
    return header;
  }

  function groupLane(group) {
    var lane = el('section', 'org-chart-group' + (state.projection && state.projection.ceo ? ' has-ceo' : ''));
    lane.dataset.spaceId = group.spaceId;
    lane.setAttribute('aria-label', group.name + tr('组织关系',"Organization"));
    lane.appendChild(groupHeader(group));
    var leaderBlock = el('div', 'org-chart-leader-block');
    leaderBlock.appendChild(el('span', 'org-chart-section-label', tr('负责人',"Lead")));
    leaderBlock.appendChild(makeNode(group.leader, 'leader'));
    lane.appendChild(leaderBlock);
    if (!state.collapsed[group.spaceId]) {
      var members = el('div', 'org-chart-members' + (group.members.length ? ' has-members' : ''));
      members.appendChild(el('span', 'org-chart-section-label', tr('成员',"Member")));
      var memberGrid = el('div', 'org-chart-member-grid');
      if (!group.members.length) memberGrid.appendChild(el('span', 'org-chart-no-members', tr('暂无其他成员',"No other members")));
      group.members.forEach(function (member) { memberGrid.appendChild(makeNode(member, 'member')); });
      members.appendChild(memberGrid);
      lane.appendChild(members);
    }
    return lane;
  }

  function unassignedLane(nodes) {
    if (!nodes || !nodes.length) return null;
    var lane = el('section', 'org-chart-group org-chart-unassigned');
    lane.dataset.spaceId = '';
    var header = el('header', 'org-chart-group-header');
    var title = el('div', 'org-chart-group-title-wrap');
    title.appendChild(el('h3', 'org-chart-group-title', tr('未分配 Bot',"Unassigned Bots")));
    title.appendChild(el('span', 'org-chart-group-meta', countLabel(nodes.length,' 个 Bot 尚未加入空间','Bot has not joined a space','Bots have not joined a space')));
    header.appendChild(title);
    lane.appendChild(header);
    var grid = el('div', 'org-chart-unassigned-grid');
    nodes.forEach(function (node) { grid.appendChild(makeNode(node, 'unassigned')); });
    lane.appendChild(grid);
    return lane;
  }

  function detailFor(node) {
    var detail = el('section', 'org-chart-detail');
    detail.id = 'org-chart-node-detail';
    detail.setAttribute('aria-live', 'polite');
    detail.setAttribute('aria-label', tr('组织节点详情',"Organization node details"));
    if (!node) {
      detail.appendChild(el('span', 'org-chart-detail-empty', tr('选择主脑、负责人或成员 Bot 查看详情。',"Select the Main Bot, a lead, or a member Bot to view details.")));
      return detail;
    }
    var copy = el('div', 'org-chart-detail-copy');
    copy.appendChild(el('strong', 'org-chart-detail-name', node.name));
    copy.appendChild(el('span', 'org-chart-detail-role', nodeRole(node)));
    var meta = modelLine(node);
    if (meta) copy.appendChild(el('span', 'org-chart-detail-meta', meta));
    if (node.sharedSpaceCount > 1) copy.appendChild(el('span', 'org-chart-detail-meta', tr('已加入 ',"Joined ") + countLabel(node.sharedSpaceCount,' 个空间','space')));
    if (node.spaceId && node.unsupportedReason) copy.appendChild(el('span', 'org-chart-detail-warning', reasonLabel(node.unsupportedReason)));
    detail.appendChild(avatar(node, node.kind === 'ceo' ? 'ceo' : node.kind === 'leader' ? 'leader' : 'member'));
    detail.appendChild(copy);
    var actions = el('div', 'org-chart-detail-actions');
    var open = el('button', 'org-chart-detail-open');
    open.type = 'button';
    open.id = 'org-chart-enter';
    if (node.spaceId) {
      open.textContent = node.kind === 'member' ? tr('与 TA 私聊',"Direct chat") : tr('进入空间群聊',"Open space group chat");
      open.setAttribute('aria-label', open.textContent + tr('：',': ') + text(node.name, 'Bot'));
      open.dataset.nodeAction = 'open-space';
      open.addEventListener('click', function () {
        if (typeof state.options.onOpenSpace === 'function') state.options.onOpenSpace({ spaceId: node.spaceId, botId: node.botId, mode: node.kind === 'member' ? 'private' : 'group' });
      });
    } else {
      open.textContent = tr('打开对话',"Open chat");
      open.setAttribute('aria-label', tr('打开对话：',"Open chat: ") + text(node.name, 'Bot'));
      open.dataset.nodeAction = 'open-bot';
      open.addEventListener('click', function () {
        if (typeof state.options.onOpenBot === 'function') state.options.onOpenBot(node.botId);
      });
    }
    // A scoped space entry may be unavailable while the Bot itself remains
    // available through the ordinary global conversation.
    if (node.spaceId && node.unsupportedReason) {
      open.disabled = true;
      open.title = reasonLabel(node.unsupportedReason);
    }
    actions.appendChild(open);
    if (node.botId && typeof state.options.onOpenDashboard === 'function') {
      var dashboard = el('button', 'org-chart-detail-data', tr('查看数据',"View data"));
      dashboard.type = 'button';
      dashboard.id = 'org-chart-view-data';
      dashboard.dataset.nodeAction = 'open-dashboard';
      dashboard.setAttribute('aria-label', tr('查看数据：',"View data: ") + text(node.name, 'Bot'));
      dashboard.addEventListener('click', function () {
        var scope = node.kind === 'ceo' ? 'ceo' : node.kind === 'leader' ? 'leader' : 'bot';
        state.options.onOpenDashboard({ view: scope, botId: node.botId, spaceId: node.spaceId || '' });
      });
      actions.appendChild(dashboard);
    }
    detail.appendChild(actions);
    return detail;
  }

  function renderSelection() {
    if (!state.detail) return;
    state.detail.replaceWith(detailFor(findNode(state.selectedId)));
    state.detail = document.getElementById('org-chart-node-detail');
    if (state.nodeLayer) {
      Array.prototype.forEach.call(state.nodeLayer.querySelectorAll('[data-node-id]'), function (node) {
        var selected = node.dataset.nodeId === state.selectedId;
        var linked = !selected && !!(selectedNode() && node.dataset.botId && selectedNode().botId === node.dataset.botId);
        node.classList.toggle('is-selected', selected);
        node.classList.toggle('is-linked', linked);
        if (linked) node.dataset.linkedBot = 'true'; else node.removeAttribute('data-linked-bot');
        node.setAttribute('aria-pressed', String(selected));
      });
    }
  }

  function cancelScheduledEdges() {
    if (!state.drawFrame) return;
    if (root.cancelAnimationFrame) root.cancelAnimationFrame(state.drawFrame);
    else if (root.clearTimeout) root.clearTimeout(state.drawFrame);
    state.drawFrame = 0;
  }

  function scheduleEdges() {
    if (state.drawFrame) return;
    var raf = root.requestAnimationFrame || function (callback) { return root.setTimeout(callback, 0); };
    state.drawFrame = raf(function () { state.drawFrame = 0; drawEdges(); });
  }

  function groupElement(spaceId) {
    if (!state.nodeLayer) return null;
    var groups = state.nodeLayer.querySelectorAll('.org-chart-group[data-space-id]');
    for (var i = 0; i < groups.length; i++) {
      if (groups[i].dataset.spaceId === String(spaceId || '')) return groups[i];
    }
    return null;
  }

  function addArrowMarker() {
    var defs = svg('defs', {});
    var marker = svg('marker', { id: 'org-chart-arrow', markerWidth: 6, markerHeight: 6, refX: 5.2, refY: 3,
      orient: 'auto', markerUnits: 'strokeWidth', viewBox: '0 0 6 6' });
    marker.appendChild(svg('path', { d: 'M 0 0 L 6 3 L 0 6 Z', fill: 'context-stroke' }));
    defs.appendChild(marker);
    state.edgeLayer.appendChild(defs);
  }

  function orthogonalPath(sourceX, sourceY, targetX, targetY) {
    if (targetY <= sourceY + 2) return 'M ' + sourceX + ' ' + sourceY + ' L ' + targetX + ' ' + targetY;
    var middleY = sourceY + Math.max(10, (targetY - sourceY) * 0.52);
    return 'M ' + sourceX + ' ' + sourceY + ' V ' + middleY + ' H ' + targetX + ' V ' + targetY;
  }

  function drawEdges() {
    if (!state.canvas || !state.edgeLayer || !state.projection) return;
    var canvasRect = state.canvas.getBoundingClientRect();
    var width = Math.max(state.canvas.clientWidth, state.canvas.scrollWidth);
    var height = Math.max(state.canvas.clientHeight, state.canvas.scrollHeight);
    state.edgeLayer.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    state.edgeLayer.setAttribute('width', width);
    state.edgeLayer.setAttribute('height', height);
    while (state.edgeLayer.firstChild) state.edgeLayer.removeChild(state.edgeLayer.firstChild);
    addArrowMarker();
    (state.projection.edges || []).forEach(function (edge) {
      var source = findNodeElement(edge.source);
      var target = findNodeElement(edge.target);
      if (!source || !target) return;
      var sourceRect = source.getBoundingClientRect(), targetRect = target.getBoundingClientRect();
      var sourceX = sourceRect.left - canvasRect.left + sourceRect.width / 2;
      var sourceY = sourceRect.bottom - canvasRect.top;
      var targetX = targetRect.left - canvasRect.left + targetRect.width / 2;
      var targetY = targetRect.top - canvasRect.top;
      if (edge.kind === 'oversight') {
        // Route the CEO branch to the space lane's top edge. A local gutter in
        // the lane then continues the stem into the visible leader row, so the
        // connector never paints across a name or model label.
        var group = groupElement(edge.spaceId), groupRect = group && group.getBoundingClientRect();
        if (groupRect) {
          targetX = groupRect.left - canvasRect.left + groupRect.width / 2;
          targetY = groupRect.top - canvasRect.top + 1;
        }
      }
      var path = svg('path', { d: orthogonalPath(sourceX, sourceY, targetX, targetY),
        'class': 'org-chart-edge org-chart-edge-' + (edge.kind || 'membership') + (edge.kind === 'membership' ? ' org-chart-edge-proxy' : ''),
        'data-edge-id': edge.id, 'data-edge-kind': edge.kind || 'membership' });
      path.setAttribute('aria-hidden', 'true');
      if (edge.kind === 'oversight') path.setAttribute('marker-end', 'url(#org-chart-arrow)');
      state.edgeLayer.appendChild(path);
    });
  }

  function findNodeElement(nodeId) {
    if (!state.nodeLayer) return null;
    var nodes = state.nodeLayer.querySelectorAll('[data-node-id]');
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].dataset.nodeId === nodeId) return nodes[i];
    }
    return null;
  }

  function preserveViewState() {
    var result = null;
    if (state.scroll) {
      result = { left: state.scroll.scrollLeft || 0, top: state.scroll.scrollTop || 0 };
      var active = document.activeElement;
      if (active && state.nodeLayer && state.nodeLayer.contains(active)) {
        if (active.dataset && active.dataset.nodeId) result.nodeId = active.dataset.nodeId;
        else if (active.dataset && active.dataset.collapseSpaceId) result.collapseSpaceId = active.dataset.collapseSpaceId;
        else if (active.id) result.id = active.id;
      }
    }
    return result;
  }

  function restoreViewState(saved) {
    if (!saved || !state.scroll) return;
    state.scroll.scrollLeft = saved.left || 0;
    state.scroll.scrollTop = saved.top || 0;
    var target = null;
    if (saved.nodeId) target = findNodeElement(saved.nodeId);
    if (!target && saved.collapseSpaceId && state.nodeLayer) {
      var collapseButtons = state.nodeLayer.querySelectorAll('[data-collapse-space-id]');
      for (var i = 0; i < collapseButtons.length; i++) {
        if (collapseButtons[i].dataset.collapseSpaceId === saved.collapseSpaceId) { target = collapseButtons[i]; break; }
      }
    }
    if (!target && saved.id) target = document.getElementById(saved.id);
    if (target && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
    }
  }

  function unavailableView(error) {
    var panel = el('section', 'org-chart-unavailable');
    panel.id = 'org-chart-unavailable';
    panel.setAttribute('role', 'alert');
    panel.appendChild(el('strong', '', tr('组织图暂不可用',"Organization chart unavailable")));
    panel.appendChild(el('span', '', error && error.message ? error.message : tr('组织图投影模块未连接，请重新打开工作空间后重试。',"Organization chart module is disconnected. Reopen Spaces and retry.")));
    var retry = el('button', 'org-chart-retry', tr('重试',"Retry"));
    retry.type = 'button';
    retry.id = 'org-chart-retry';
    retry.addEventListener('click', function () {
      if (typeof state.options.onRetry === 'function') state.options.onRetry();
      else render(state.snapshot || {});
    });
    panel.appendChild(retry);
    return panel;
  }

  function renderChartBody() {
    if (!state.host) return;
    // Collapse/expand rebuilds the body directly, so release the previous
    // observer and frame here as well as in the full snapshot render path.
    if (state.resizeObserver) { state.resizeObserver.disconnect(); state.resizeObserver = null; }
    if (state.resizeHandler) { root.removeEventListener('resize', state.resizeHandler); state.resizeHandler = null; }
    cancelScheduledEdges();
    var saved = preserveViewState();
    state.host.replaceChildren();
    var projection = state.projection || { ceo: null, groups: [], unassigned: [], stats: {} };
    var rootView = el('div', 'org-chart');
    rootView.id = 'org-chart';
    rootView.setAttribute('aria-label', tr('主脑到空间负责人和成员 Bot 的组织图',"Organization chart from Main Bot to space leads and member Bots"));
    if (state.projectionError) {
      rootView.appendChild(unavailableView(state.projectionError));
      var unavailableShell = el('div', 'org-chart-view-shell');
      unavailableShell.id = 'org-chart-view';
      unavailableShell.appendChild(rootView);
      state.host.appendChild(unavailableShell);
      state.detail = null;
      return;
    }
    var toolbar = el('div', 'org-chart-toolbar');
    var summary = el('div', 'org-chart-summary');
    var stats = projection.stats || {};
    summary.appendChild(el('strong', 'org-chart-summary-title', tr('主脑 → 空间负责人 → 成员 Bot',"Main Bot → Space leads → Member Bots")));
    var bits = [];
    if (stats.spaceCount != null) bits.push(countLabel(stats.spaceCount,' 个空间','space'));
    if (stats.botCount != null) bits.push(countLabel(stats.botCount,' 个 Bot','Bot'));
    if (stats.sharedBotCount) bits.push(stats.sharedBotCount + tr(' 个跨空间'," across spaces"));
    if (stats.unassignedBotCount) bits.push(stats.unassignedBotCount + tr(' 个未分配'," unassigned"));
    summary.appendChild(el('span', 'org-chart-summary-meta', bits.join(' · ')));
    toolbar.appendChild(summary);
    var fit = el('button', 'org-chart-fit', tr('定位主脑',"Locate Main Bot"));
    fit.type = 'button';
    fit.id = 'org-chart-fit';
    fit.addEventListener('click', function () {
      if (!state.scroll) return;
      state.scroll.scrollLeft = 0;
      state.scroll.scrollTop = 0;
      var ceo = state.nodeLayer && state.nodeLayer.querySelector('[data-kind="ceo"]');
      if (ceo && typeof ceo.scrollIntoView === 'function') ceo.scrollIntoView({ block: 'start', inline: 'center' });
      scheduleEdges();
    });
    toolbar.appendChild(fit);
    rootView.appendChild(toolbar);
    var scroll = el('div', 'org-chart-scroll');
    scroll.id = 'org-chart-stage';
    var canvas = el('div', 'org-chart-canvas');
    var edges = svg('svg', { 'class': 'org-chart-edges', role: 'presentation', focusable: 'false' });
    canvas.appendChild(edges);
    state.scroll = scroll;
    state.canvas = canvas;
    state.edgeLayer = edges;
    state.nodeLayer = canvas;
    if (projection.ceo) {
      var ceoSection = el('section', 'org-chart-ceo-section');
      ceoSection.appendChild(el('span', 'org-chart-section-label', tr('全局主脑',"Main Bot")));
      ceoSection.appendChild(makeNode(projection.ceo, 'ceo'));
      canvas.appendChild(ceoSection);
    } else {
      var missing = el('div', 'org-chart-missing-ceo');
      missing.appendChild(el('strong', '', tr('尚未设置主脑',"No Main Bot set")));
      missing.appendChild(el('span', '', tr('组织图只展示已确认的组织身份，不会猜测负责人。',"The chart shows confirmed organization roles only. Leads are never inferred.")));
      canvas.appendChild(missing);
    }
    var groups = el('div', 'org-chart-groups');
    (projection.groups || []).forEach(function (group) { groups.appendChild(groupLane(group)); });
    if (projection.unassigned && projection.unassigned.length) {
      var unassigned = unassignedLane(projection.unassigned);
      if (unassigned) groups.appendChild(unassigned);
    }
    if (!projection.groups.length && !projection.unassigned.length) {
      groups.appendChild(el('div', 'org-chart-no-groups', tr('还没有空间或可归属的 Bot。',"No spaces or assigned Bots yet.")));
    }
    canvas.appendChild(groups);
    scroll.appendChild(canvas);
    rootView.appendChild(scroll);
    state.detail = detailFor(findNode(state.selectedId));
    rootView.appendChild(state.detail);
    var chartShell = el('div', 'org-chart-view-shell');
    chartShell.id = 'org-chart-view';
    chartShell.appendChild(rootView);
    state.host.appendChild(chartShell);
    if (root.ResizeObserver) {
      state.resizeObserver = new root.ResizeObserver(scheduleEdges);
      state.resizeObserver.observe(chartShell || rootView);
    } else {
      state.resizeHandler = scheduleEdges;
      root.addEventListener('resize', state.resizeHandler);
    }
    restoreViewState(saved);
    scheduleEdges();
  }

  function render(snapshot) {
    state.snapshot = snapshot && typeof snapshot === 'object' ? snapshot : {};
    state.projectionError = null;
    try {
      if (!root.OpenBotOrgChartModel || typeof root.OpenBotOrgChartModel.build !== 'function') {
        throw new Error(tr('组织图投影模块未加载',"Organization chart module not loaded"));
      }
      state.projection = root.OpenBotOrgChartModel.build(state.snapshot);
      if (!state.projection || typeof state.projection !== 'object') throw new Error(tr('组织图投影返回无效数据',"Organization chart returned invalid data"));
    } catch (error) {
      state.projectionError = error instanceof Error ? error : new Error(tr('组织图投影失败',"Organization chart projection failed"));
      state.projection = null;
    }
    if (!findNode(state.selectedId)) state.selectedId = '';
    if (state.resizeObserver) { state.resizeObserver.disconnect(); state.resizeObserver = null; }
    if (state.resizeHandler) { root.removeEventListener('resize', state.resizeHandler); state.resizeHandler = null; }
    if (state.host) renderChartBody();
  }

  function mount(host, options) {
    if (!host) return null;
    state.host = host;
    state.options = options || {};
    render(state.options.snapshot || {});
    return {
      update: function (snapshot) { render(snapshot); },
      destroy: function () {
        cancelScheduledEdges();
        if (state.resizeObserver) state.resizeObserver.disconnect();
        if (state.resizeHandler) root.removeEventListener('resize', state.resizeHandler);
        state.resizeObserver = null;
        state.resizeHandler = null;
        if (state.host) state.host.replaceChildren();
        state.host = null;
        state.scroll = null;
        state.canvas = null;
        state.edgeLayer = null;
        state.nodeLayer = null;
        state.detail = null;
      }
    };
  }

  root.OpenBotOrgChart = { mount: mount, update: render, destroy: function () {} };
}(window));
