(function (root) {
  'use strict';

  function tr(zh, en) {
    return root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function' ? root.OpenBotI18n.t(zh, en) : zh;
  }

  var DETAIL = {
    binding_ok: tr('Bot 绑定有效', 'Bot binding is valid'),
    binding_invalid: tr('Bot 绑定无效，请重新选择执行器', 'Bot binding is invalid; choose an executor again'),
    binding_unverified: tr('Bot 绑定尚未检查', 'Bot binding has not been checked'),
    config_ok: tr('模型配置正常', 'Model configuration is OK'),
    no_provider: tr('未选择模型服务', 'No provider selected'),
    no_model: tr('未填写模型名称', 'No model configured'),
    no_key: tr('未配置模型凭据', 'No model credential'),
    no_base_url: tr('服务地址缺失', 'Missing service address'),
    wiring_ok: tr('Harness 已接线，未发现静态阻断', 'Harness is wired with no static blocker'),
    wiring_missing: tr('Harness 不可用', 'Harness unavailable'),
    wiring_unverified: tr('Harness 尚未检查', 'Harness has not been checked'),
    harness_locked: tr('Harness 保留了上次运行锁，需核查现场', 'Harness retains a prior run lock; inspect it'),
    harness_unavailable: tr('Harness 当前无法接入', 'Harness cannot be admitted'),
    harness_missing: tr('未检测到执行器程序', 'Executor program is not installed'),
    harness_detection_unavailable: tr('执行器检测不可用', 'Executor detection is unavailable'),
    native_unprobed: tr('CLI 执行器尚未接入自检', 'CLI executor is not probed here'),
    native_login_unverified: tr('已检测到执行器程序；登录与握手未验证',
      'Executor is installed; login and protocol handshake are unverified'),
    remote_unprobed: tr('节点端 Harness 尚未接入自检', 'Remote harness is not probed here'),
    executor_outcome_unknown: tr('上次执行结果未知，Harness 暂不能接新任务',
      'A prior outcome is unknown; the harness cannot admit a new run'),
    external_unsupported: tr('外部 AG-UI 执行器，尚未接入自检', 'External AG-UI executor; not probed here'),
    reply_ok: tr('已回复“你好”', 'Replied to hello'),
    reply_empty: tr('没有返回文字', 'Empty reply'),
    tool_ok: tr('能发起工具调用', 'Tool call works'),
    tool_missing: tr('没有发起工具调用', 'No tool call returned'),
    tool_other: tr('调用了错误的工具', 'Called an unexpected tool'),
    api_error: tr('模型服务拒绝请求', 'Provider rejected the request'),
    login_required: tr('需要重新登录', 'Login required'),
    network: tr('无法连接模型服务', 'Cannot reach the provider'),
    timeout: tr('模型响应超时', 'Model timed out'),
    invalid_response: tr('模型返回格式无效', 'Invalid model response'),
    truncated: tr('回答被截断', 'Response truncated'),
    response_too_large: tr('响应过大', 'Response too large'),
    invalid_url: tr('服务地址无效', 'Invalid service address'),
    aborted: tr('检测已取消', 'Check canceled'),
    agent_missing: tr('找不到绑定的智能体', 'Bound agent missing'),
    provider_invalid: tr('模型服务配置无效', 'Invalid provider configuration'),
    not_checked: tr('未检测', 'Not checked'),
    check_failed: tr('检测失败', 'Check failed'),
    unknown: tr('未知原因', 'Unknown reason'),
  };

  var STATUS = {
    healthy: tr('健康', 'Healthy'),
    degraded: tr('待改善', 'Degraded'),
    unhealthy: tr('不健康', 'Unhealthy'),
    unchecked: tr('待检测', 'Not checked'),
    stale: tr('已过期', 'Stale'),
    checking: tr('检测中', 'Checking'),
    unverified: tr('未验证', 'Unverified'),
    not_applicable: tr('不适用', 'N/A'),
  };

  var LAYERS = ['bot', 'harness', 'model'];
  var LAYER_LABEL = {
    bot: tr('Bot', 'Bot'),
    harness: tr('Harness', 'Harness'),
    model: tr('模型', 'Model'),
  };
  var CHECK_LABEL = {
    binding: tr('Bot 绑定', 'Bot binding'),
    config: tr('模型配置', 'Model config'),
    hello: tr('你好回复', 'Hello'),
    tools: tr('工具调用', 'Tools'),
    wiring: tr('Harness', 'Harness'),
  };
  var CHECK_ORDER = { bot: ['binding'], harness: ['wiring'], model: ['config', 'hello', 'tools'] };
  var FILTERS = [
    { id: 'all', label: tr('全部', 'All') },
    { id: 'issues', label: tr('异常', 'Issues') },
    { id: 'model', label: tr('模型异常', 'Model issues') },
    { id: 'harness', label: tr('Harness 异常', 'Harness issues') },
    { id: 'unverified', label: tr('未验证', 'Unverified') },
    { id: 'cooling', label: tr('冷却中', 'Cooling') },
  ];

  var state = {
    rows: [], at: 0, warning: '', loading: false, error: '',
    running: 0, filter: 'all', search: '', focusBotId: '', expanded: Object.create(null),
  };
  var dom = {};
  var focusBefore = null;
  var keyHandler = null;
  var onCloseCallback = null;

  function detailText(code, meta) {
    var status = meta && Number(meta.httpStatus);
    if (code === 'api_error' && status) {
      if (status === 401 || status === 403) return tr('凭据被拒绝，请更新 API Key（HTTP ' + status + '）',
        'Credential rejected; update the API key (HTTP ' + status + ')');
      if (status === 404) return tr('模型或接口不存在（HTTP 404）', 'Model or endpoint not found (HTTP 404)');
      if (status === 408) return tr('模型服务响应超时（HTTP 408）', 'Provider timed out (HTTP 408)');
      if (status === 429) return tr('请求受限或额度不足（HTTP 429）', 'Rate limited or out of quota (HTTP 429)');
      if (status >= 500) return tr('模型服务暂时不可用（HTTP ' + status + '）',
        'Provider temporarily unavailable (HTTP ' + status + ')');
    }
    var text = DETAIL[code] || DETAIL.unknown;
    if (code === 'api_error' && status) text += '（HTTP ' + status + '）';
    return text;
  }

  function el(tag, className, value) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined && value !== null) node.textContent = String(value);
    return node;
  }

  function button(label, className) {
    var node = el('button', className || 'ob-health-btn', label);
    node.type = 'button';
    return node;
  }

  function timeAgo(ms) {
    if (!ms) return tr('从未检测', 'Never checked');
    var diff = Date.now() - ms;
    if (diff < 60000) return tr('刚刚', 'just now');
    if (diff < 3600000) return Math.round(diff / 60000) + tr(' 分钟前', ' min ago');
    if (diff < 86400000) return Math.round(diff / 3600000) + tr(' 小时前', ' h ago');
    return Math.round(diff / 86400000) + tr(' 天前', ' d ago');
  }

  function elapsed(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    return ms < 1000 ? Math.round(ms) + 'ms' : (ms / 1000).toFixed(1) + 's';
  }

  function isCooling(row) {
    return Boolean(row && row.restUntil && row.restUntil > Date.now());
  }

  function layer(row, id) {
    return row && row.layers && row.layers[id] ? row.layers[id] : { status: 'unchecked', score: null, detailCode: 'not_checked' };
  }

  function baseStatus(row) {
    return row && row.overall ? row.overall : row.status;
  }

  function displayStatus(row) {
    if (row.status === 'stale') {
      var base = STATUS[baseStatus(row)] || STATUS.unchecked;
      return tr('上次' + base + ' · 已过期', 'Last ' + base + ' · stale');
    }
    return STATUS[row.status] || STATUS[baseStatus(row)] || row.status;
  }

  function statusRank(row) {
    var status = baseStatus(row);
    if (status === 'unhealthy') return 0;
    if (status === 'degraded') return 1;
    if (status === 'unverified') return 2;
    if (row.status === 'stale') return 3;
    if (status === 'unchecked') return 4;
    if (row.status === 'checking') return 5;
    if (status === 'healthy') return 6;
    return 7;
  }

  function sortedRows(rows) {
    return rows.slice().sort(function (a, b) {
      var rank = statusRank(a) - statusRank(b);
      if (rank) return rank;
      return String(a.name || a.id).localeCompare(String(b.name || b.id));
    });
  }

  function checkOf(row, id) {
    return (row.checks || []).find(function (item) { return item.id === id; });
  }

  function summarize() {
    var out = {
      total: state.rows.length, healthy: 0, degraded: 0, unhealthy: 0,
      unchecked: 0, unverified: 0, stale: 0, cooling: 0,
      layers: {
        bot: { healthy: 0, degraded: 0, unhealthy: 0, unverified: 0 },
        harness: { healthy: 0, degraded: 0, unhealthy: 0, unverified: 0 },
        model: { healthy: 0, degraded: 0, unhealthy: 0, unverified: 0 },
      },
    };
    state.rows.forEach(function (row) {
      var status = baseStatus(row);
      if (out[status] !== undefined) out[status] += 1;
      if (row.status === 'stale') out.stale += 1;
      if (isCooling(row)) out.cooling += 1;
      LAYERS.forEach(function (id) {
        var statusOfLayer = layer(row, id).status;
        if (out.layers[id][statusOfLayer] !== undefined) out.layers[id][statusOfLayer] += 1;
      });
    });
    return out;
  }

  function addSummaryChip(classSuffix, text) {
    dom.summary.appendChild(el('span', 'ob-health-chip ob-health-chip-' + classSuffix, text));
  }

  function layerSummary(id, counts) {
    var label = LAYER_LABEL[id];
    var parts = [];
    if (counts.healthy) parts.push(tr(counts.healthy + ' 正常', counts.healthy + ' OK'));
    if (counts.degraded) parts.push(tr(counts.degraded + ' 待改善', counts.degraded + ' degraded'));
    if (counts.unhealthy) parts.push(tr(counts.unhealthy + ' 异常', counts.unhealthy + ' failed'));
    if (counts.unverified) parts.push(tr(counts.unverified + ' 未验证', counts.unverified + ' unverified'));
    return label + ' ' + (parts.join(' · ') || tr('待检测', 'not checked'));
  }

  function renderSummary() {
    if (!dom.summary) return;
    dom.summary.textContent = '';
    var s = summarize();
    addSummaryChip('total', tr('共 ' + s.total + ' 个 Bot', s.total + ' Bots'));
    if (state.focusBotId) {
      var focused = state.rows.find(function (row) { return row.id === state.focusBotId; });
      if (focused) {
        var clear = button(tr('仅看 ' + focused.name + ' ×', 'Only ' + focused.name + ' ×'), 'ob-health-chip ob-health-chip-focus');
        clear.setAttribute('aria-label', tr('清除 Bot 筛选：' + focused.name, 'Clear Bot filter: ' + focused.name));
        clear.addEventListener('click', function () {
          state.focusBotId = '';
          render();
        });
        dom.summary.appendChild(clear);
      }
    }
    if (s.unhealthy) addSummaryChip('bad', tr('总异常 ' + s.unhealthy, s.unhealthy + ' unhealthy'));
    if (s.degraded) addSummaryChip('warn', tr('待改善 ' + s.degraded, s.degraded + ' degraded'));
    if (s.unverified) addSummaryChip('muted', tr('未验证 ' + s.unverified, s.unverified + ' unverified'));
    if (s.cooling) addSummaryChip('warn', tr('冷却 ' + s.cooling, 'Cooling ' + s.cooling));
    LAYERS.forEach(function (id) {
      var count = s.layers[id];
      var suffix = count.unhealthy ? 'bad' : count.degraded || count.unverified ? 'warn' : count.healthy ? 'ok' : 'muted';
      addSummaryChip(suffix, layerSummary(id, count));
    });
  }

  function hasIdentity(row) {
    return Boolean(row && row.identityKey && !row.external);
  }

  function canCheck(row) {
    return Boolean(row && (hasIdentity(row) || row.external));
  }

  function layerTitle(row, id) {
    var value = layer(row, id);
    var ids = CHECK_ORDER[id] || [];
    var first = ids.map(function (checkId) { return checkOf(row, checkId); }).find(function (item) {
      return item && (item.status === 'fail' || item.status === 'unverified');
    });
    return (value.status === 'healthy' ? '' : (STATUS[value.status] || '') + ' · ') +
      (first ? detailText(first.detailCode, first) : '');
  }

  function renderLayerSegment(row, id) {
    var value = layer(row, id);
    var status = value.status || 'unchecked';
    var node = el('div', 'ob-health-layer ob-health-layer-' + status);
    node.dataset.layer = id;
    node.dataset.status = status;
    node.title = layerTitle(row, id);
    var top = el('div', 'ob-health-layer-top');
    top.appendChild(el('span', 'ob-health-layer-label', LAYER_LABEL[id]));
    top.appendChild(el('span', 'ob-health-layer-state', STATUS[status] || status));
    node.appendChild(top);
    var score = Number.isFinite(value.score) ? String(value.score) : '—';
    node.appendChild(el('strong', 'ob-health-layer-score', score));
    return node;
  }

  function issueText(row) {
    if (row.status === 'stale') return tr('结果已过期；下列分数是上次检查，不代表当前状态。',
      'Results are stale; the values below are from the last check, not the current state.');
    var id = row.bottleneck;
    if (!id) return '';
    var value = layer(row, id);
    if (value.status === 'healthy') return '';
    var check = (CHECK_ORDER[id] || []).map(function (checkId) { return checkOf(row, checkId); }).find(function (item) {
      return item && (item.status === 'fail' || item.status === 'unverified');
    });
    if (!check) return LAYER_LABEL[id] + '：' + (STATUS[value.status] || value.status);
    var reason = LAYER_LABEL[id] + '：' + detailText(check.detailCode, check);
    if (check.reason) reason += ' · ' + check.reason;
    return reason;
  }

  function renderCheck(check) {
    var item = el('div', 'ob-health-check-row ob-health-check-' + check.status);
    var head = el('div', 'ob-health-check-head');
    head.appendChild(el('span', 'ob-health-check-name', CHECK_LABEL[check.id] || check.id));
    var status = check.status === 'pass' ? tr('通过', 'Pass') : check.status === 'fail' ? tr('失败', 'Fail') :
      check.status === 'skip' ? tr('未执行', 'Skipped') : tr('未验证', 'Unverified');
    head.appendChild(el('span', 'ob-health-check-result', status));
    item.appendChild(head);
    var reason = detailText(check.detailCode, check);
    if (check.ms) reason += ' · ' + elapsed(check.ms);
    if (check.reason) reason += ' · ' + check.reason;
    item.appendChild(el('p', 'ob-health-check-reason', reason));
    if (check.sample) item.appendChild(el('p', 'ob-health-sample', tr('回复示例：', 'Reply: ') + '“' + check.sample + '”'));
    return item;
  }

  function renderDetail(row) {
    var detail = el('div', 'ob-health-detail');
    detail.id = 'ob-health-detail-' + row.id;
    detail.hidden = !state.expanded[row.id];
    LAYERS.forEach(function (id) {
      var value = layer(row, id);
      var section = el('section', 'ob-health-detail-section');
      var head = el('div', 'ob-health-detail-head');
      head.appendChild(el('h4', 'ob-health-detail-title', LAYER_LABEL[id]));
      var score = Number.isFinite(value.score) ? String(value.score) : '—';
      head.appendChild(el('span', 'ob-health-detail-score', score + ' · ' + (STATUS[value.status] || value.status)));
      section.appendChild(head);
      (CHECK_ORDER[id] || []).forEach(function (checkId) {
        var found = checkOf(row, checkId);
        if (found) section.appendChild(renderCheck(found));
      });
      detail.appendChild(section);
    });
    return detail;
  }

  function safeColor(value) {
    return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? String(value) : '#5b8cff';
  }

  function renderAvatar(row, identities) {
    var wrap = el('span', 'ob-health-avatar');
    wrap.setAttribute('aria-hidden', 'true');
    var avatars = root.OpenBotAvatars;
    if (avatars && typeof avatars.markup === 'function') {
      var pose = row && row.status === 'checking' ? 'thinking' : 'idle';
      wrap.innerHTML = avatars.markup(row && row.avatar, safeColor(row && row.color), {
        size: 'list',
        pose: pose,
        identity: identities && row ? identities.get(row.id) : undefined,
      });
      return wrap;
    }
    var fallback = el('span', 'ob-health-avatar-fallback',
      Array.from(String((row && (row.name || row.id)) || '?').trim())[0] || 'B');
    fallback.style.background = safeColor(row && row.color);
    wrap.appendChild(fallback);
    return wrap;
  }

  function renderCard(row, identities) {
    var card = el('article', 'ob-health-card');
    card.dataset.botId = row.id;
    card.dataset.status = row.status;
    card.dataset.overall = baseStatus(row);
    card.dataset.cooling = isCooling(row) ? '1' : '0';
    if (state.expanded[row.id]) card.classList.add('is-expanded');

    var head = el('div', 'ob-health-card-head');
    head.appendChild(renderAvatar(row, identities));
    var identity = el('div', 'ob-health-identity');
    identity.appendChild(el('h3', 'ob-health-name', row.name));
    var meta = [
      row.inherited ? tr('默认配置', 'default') : row.providerId || tr('未选服务', 'no provider'),
      row.model || tr('未选模型', 'no model'),
      row.harness ? 'harness: ' + row.harness : '',
    ].filter(Boolean).join(' · ');
    identity.appendChild(el('p', 'ob-health-meta', meta));
    var status = el('span', 'ob-health-status ob-health-status-' + (row.status === 'stale' ? 'stale' : baseStatus(row)),
      displayStatus(row));
    head.appendChild(identity);
    head.appendChild(status);
    card.appendChild(head);

    var layers = el('div', 'ob-health-layers');
    LAYERS.forEach(function (id) { layers.appendChild(renderLayerSegment(row, id)); });
    card.appendChild(layers);

    var issue = issueText(row);
    if (issue) card.appendChild(el('p', 'ob-health-issue', issue));

    var bits = [];
    if (row.sharedWith > 1) bits.push(tr('共享 ×' + row.sharedWith, 'Shared ×' + row.sharedWith));
    if (isCooling(row)) {
      var seconds = Math.max(1, Math.ceil((row.restUntil - Date.now()) / 1000));
      bits.push(tr('冷却 ' + seconds + 's', 'Cooling ' + seconds + 's'));
    }
    var hello = checkOf(row, 'hello');
    var tools = checkOf(row, 'tools');
    if (hello && hello.ms) bits.push(tr('你好 ' + elapsed(hello.ms), 'Hello ' + elapsed(hello.ms)));
    if (tools && tools.ms) bits.push(tr('工具 ' + elapsed(tools.ms), 'Tools ' + elapsed(tools.ms)));
    if (row.checkedAt) bits.push(timeAgo(row.checkedAt));
    var foot = el('div', 'ob-health-card-foot');
    foot.appendChild(el('div', 'ob-health-foot-meta', bits.join(' · ') || tr('尚未检测', 'Not checked')));
    var actions = el('div', 'ob-health-card-actions');
    var expand = button(state.expanded[row.id] ? tr('收起', 'Hide') : tr('详情', 'Details'), 'ob-health-btn ob-health-expand');
    expand.setAttribute('aria-expanded', state.expanded[row.id] ? 'true' : 'false');
    expand.setAttribute('aria-controls', 'ob-health-detail-' + row.id);
    var run = button(row.status === 'checking' ? tr('检测中…', 'Checking…') : isCooling(row) ? tr('强制重试', 'Retry now') : tr('检测', 'Check'),
      'ob-health-btn ob-health-card-run');
    run.disabled = !canCheck(row) || state.running > 0 || row.status === 'checking';
    if (isCooling(row)) run.title = tr('上次被限流或服务异常，冷却期内批量检测会跳过；点击可强制重试一次。',
      'The last check was rate-limited or the provider failed; bulk checks skip it until cooldown ends. Click to retry once.');
    expand.addEventListener('click', function () {
      state.expanded[row.id] = !state.expanded[row.id];
      card.classList.toggle('is-expanded', state.expanded[row.id]);
      var details = document.getElementById('ob-health-detail-' + row.id);
      if (details) details.hidden = !state.expanded[row.id];
      expand.textContent = state.expanded[row.id] ? tr('收起', 'Hide') : tr('详情', 'Details');
      expand.setAttribute('aria-expanded', state.expanded[row.id] ? 'true' : 'false');
    });
    run.addEventListener('click', function () { runQueue([row], { force: true }); });
    actions.appendChild(expand);
    actions.appendChild(run);
    foot.appendChild(actions);
    card.appendChild(foot);
    card.appendChild(renderDetail(row));
    return card;
  }

  function matchesFilter(row) {
    if (state.focusBotId && row.id !== state.focusBotId) return false;
    if (state.filter === 'issues') return ['unhealthy', 'degraded'].includes(baseStatus(row));
    if (state.filter === 'model') return ['unhealthy', 'degraded'].includes(layer(row, 'model').status);
    if (state.filter === 'harness') return ['unhealthy', 'degraded'].includes(layer(row, 'harness').status);
    if (state.filter === 'unverified') return baseStatus(row) === 'unverified';
    if (state.filter === 'cooling') return isCooling(row);
    return true;
  }

  function matchesSearch(row) {
    var query = String(state.search || '').trim().toLocaleLowerCase();
    if (!query) return true;
    return [row.name, row.id, row.providerId, row.model, row.harness]
      .filter(Boolean).join(' ').toLocaleLowerCase().includes(query);
  }

  function renderFilters() {
    if (!dom.filters) return;
    dom.filters.textContent = '';
    FILTERS.forEach(function (filter) {
      var node = button(filter.label, 'ob-health-filter');
      node.dataset.filter = filter.id;
      node.setAttribute('aria-pressed', state.filter === filter.id ? 'true' : 'false');
      if (state.filter === filter.id) node.classList.add('is-active');
      node.addEventListener('click', function () {
        state.filter = filter.id;
        render();
      });
      dom.filters.appendChild(node);
    });
  }

  function render() {
    if (!dom.body) return;
    renderSummary();
    renderFilters();
    dom.body.textContent = '';
    if (state.error) {
      dom.body.appendChild(el('p', 'ob-health-error', state.error));
      return;
    }
    if (state.loading && !state.rows.length) {
      dom.body.appendChild(el('p', 'ob-health-empty', tr('正在读取 Bot 列表…', 'Loading Bots…')));
      return;
    }
    if (!state.rows.length) {
      dom.body.appendChild(el('p', 'ob-health-empty', tr('还没有 Bot。', 'No Bots yet.')));
      return;
    }
    var rows = sortedRows(state.rows.filter(function (row) { return matchesFilter(row) && matchesSearch(row); }));
    if (!rows.length) {
      dom.body.appendChild(el('p', 'ob-health-empty', tr('没有符合当前筛选的 Bot。', 'No Bots match this filter.')));
    } else {
      var identities = root.OpenBotAvatars && typeof root.OpenBotAvatars.sidebarIdentities === 'function'
        ? root.OpenBotAvatars.sidebarIdentities(state.rows)
        : null;
      var grid = el('div', 'ob-health-grid');
      rows.forEach(function (row) { grid.appendChild(renderCard(row, identities)); });
      dom.body.appendChild(grid);
    }
    dom.runAll.disabled = state.running > 0 || !state.rows.some(canCheck);
    dom.runIssues.disabled = state.running > 0 || !state.rows.some(function (row) {
      return canCheck(row) && baseStatus(row) !== 'healthy';
    });
  }

  function setProgress(text) {
    if (dom.progress) dom.progress.textContent = text || '';
  }

  function applyResult(botId, health) {
    var row = state.rows.find(function (item) { return item.id === botId; });
    if (!row) return;
    row.status = health.status;
    row.overall = health.overall || health.status;
    row.stale = Boolean(health.stale);
    row.score = health.score;
    row.layers = health.layers || row.layers;
    row.bottleneck = health.bottleneck || null;
    row.detailCode = health.detailCode || '';
    row.checks = health.checks || [];
    row.sample = health.sample || '';
    row.checkedAt = health.checkedAt || Date.now();
    row.expiresAt = health.expiresAt || null;
    row.restUntil = health.restUntil || 0;
    row.cooling = Boolean(health.cooling);
    row.identityKey = health.identityKey || row.identityKey;
  }

  function runQueue(rows, options) {
    options = options || {};
    var force = options.force === true;
    var candidates = (rows || []).filter(canCheck);
    var targets = candidates.filter(function (row) { return force || !isCooling(row); });
    var skipped = candidates.length - targets.length;
    if (!targets.length) {
      if (skipped) setProgress(tr('有 ' + skipped + ' 个配置在限流冷却中；可点单个 Bot 的“强制重试”。',
        skipped + ' configurations are cooling down; use Retry now on one Bot to force a check.'));
      return;
    }
    if (state.running > 0) return;
    var index = 0;
    var done = 0;
    setProgress(tr('准备检测 ' + targets.length + ' 个 Bot' + (skipped ? '，跳过 ' + skipped + ' 个冷却中的配置' : '') + '…',
      'Preparing ' + targets.length + ' Bots' + (skipped ? ', skipping ' + skipped + ' cooling' : '') + '…'));
    function next() {
      if (index >= targets.length) return;
      var row = targets[index++];
      state.running += 1;
      row.status = 'checking';
      render();
      setProgress(tr('正在检测 ' + row.name + '（' + (done + 1) + '/' + targets.length + '）',
        'Checking ' + row.name + ' (' + (done + 1) + '/' + targets.length + ')'));
      root.grokbot.botHealthCheck(row.id, { force: force }).then(function (result) {
        if (result && result.health) applyResult(row.id, result.health);
        else {
          row.status = 'unchecked';
          row.overall = 'unchecked';
        }
      }).catch(function () {
        row.status = 'unchecked';
        row.overall = 'unchecked';
      }).then(function () {
        state.running -= 1;
        done += 1;
        render();
        if (done >= targets.length) setProgress(tr('本轮检测完成：' + done + ' 个 Bot。', 'Finished: ' + done + ' Bots.'));
        next();
      });
      if (state.running < 2) next();
    }
    render();
    next();
  }

  function load() {
    state.loading = true;
    state.error = '';
    render();
    return root.grokbot.botHealthSnapshot().then(function (snapshot) {
      state.loading = false;
      if (!snapshot || snapshot.ok === false) {
        state.error = (snapshot && snapshot.message) || tr('无法读取健康状态', 'Unable to read health state');
        render();
        return;
      }
      state.rows = Array.isArray(snapshot.rows) ? snapshot.rows : [];
      state.at = snapshot.at || Date.now();
      state.warning = snapshot.warning || '';
      if (state.warning) setProgress(state.warning);
      render();
    }).catch(function (error) {
      state.loading = false;
      state.error = (error && error.message) || tr('无法读取健康状态', 'Unable to read health state');
      render();
    });
  }

  function closeDialog(options) {
    if (!dom.overlay || dom.overlay.hidden) return;
    dom.overlay.hidden = true;
    dom.overlay.setAttribute('aria-hidden', 'true');
    state.running = 0;
    var cb = onCloseCallback;
    onCloseCallback = null;
    if (typeof cb === 'function') {
      try { cb(); } catch (_) {}
    }
    var restore = !(options && options.restoreFocus === false);
    if (restore && focusBefore && typeof focusBefore.focus === 'function' && document.contains(focusBefore)) focusBefore.focus();
  }

  function ensureModal() {
    if (dom.overlay) return;
    var overlay = el('div', 'ob-health-overlay');
    overlay.id = 'ob-health-dialog';
    overlay.hidden = true;
    overlay.setAttribute('aria-hidden', 'true');
    var win = el('div', 'ob-health-window');
    win.setAttribute('role', 'dialog');
    win.setAttribute('aria-modal', 'true');
    win.setAttribute('aria-labelledby', 'ob-health-title');
    var header = el('div', 'ob-health-header');
    var heading = el('div', 'ob-health-heading');
    var title = el('h2', 'ob-health-title', tr('Bot 健康中心', 'Bot health center'));
    title.id = 'ob-health-title';
    heading.appendChild(title);
    heading.appendChild(el('p', 'ob-health-subtitle', tr('分别查看 Bot 绑定、Harness 和模型连接；总体状态取最弱环节，不用单一总分掩盖具体故障。',
      'Bot binding, Harness and model connections are scored separately; the weakest layer determines the overall state.')));
    var close = button(tr('关闭', 'Close'), 'ob-health-close');
    close.setAttribute('aria-label', tr('关闭健康中心', 'Close health center'));
    header.appendChild(heading);
    header.appendChild(close);
    var toolbar = el('div', 'ob-health-toolbar');
    var summary = el('div', 'ob-health-summary');
    var actions = el('div', 'ob-health-actions');
    var runAll = button(tr('检测全部', 'Check all'), 'ob-health-btn ob-health-primary');
    var runIssues = button(tr('只测异常', 'Check issues'), 'ob-health-btn');
    var refresh = button(tr('刷新', 'Refresh'), 'ob-health-btn ob-health-quiet');
    runAll.id = 'ob-health-run-all';
    runIssues.id = 'ob-health-run-issues';
    refresh.id = 'ob-health-refresh';
    actions.appendChild(runAll);
    actions.appendChild(runIssues);
    actions.appendChild(refresh);
    toolbar.appendChild(summary);
    toolbar.appendChild(actions);
    var note = el('p', 'ob-health-note', tr('模型检测会真实调用：每个不同的“服务 + 模型 + 凭据”只发 2 次小请求（你好、工具）。共享配置复用结果；429/5xx 后冷却 60 秒，批量检测会跳过，单个 Bot 可强制重试。Harness 只做安全接线与安装探测，不自动登录或安装。',
      'Model checks make real calls: each distinct service + model + credential sends two small requests (hello, tool). Shared configurations reuse the result; 429/5xx rests for 60 seconds. Harness checks only inspect wiring and installation; they never log in or install automatically.'));
    var progress = el('p', 'ob-health-progress');
    progress.setAttribute('role', 'status');
    progress.setAttribute('aria-live', 'polite');
    var controls = el('div', 'ob-health-controls');
    var search = el('input', 'ob-health-search');
    search.type = 'search';
    search.id = 'ob-health-search';
    search.placeholder = tr('搜索 Bot、模型、Harness…', 'Search Bot, model, Harness…');
    search.setAttribute('aria-label', tr('搜索 Bot', 'Search Bots'));
    search.addEventListener('input', function () {
      state.search = search.value;
      render();
    });
    var filters = el('div', 'ob-health-filters');
    filters.setAttribute('role', 'group');
    filters.setAttribute('aria-label', tr('筛选 Bot', 'Filter Bots'));
    controls.appendChild(search);
    controls.appendChild(filters);
    var body = el('div', 'ob-health-body');
    win.appendChild(header);
    win.appendChild(toolbar);
    win.appendChild(note);
    win.appendChild(progress);
    win.appendChild(controls);
    win.appendChild(body);
    overlay.appendChild(win);
    document.body.appendChild(overlay);
    dom = {
      overlay: overlay, win: win, body: body, summary: summary, progress: progress,
      filters: filters, search: search, runAll: runAll, runIssues: runIssues,
      refresh: refresh, close: close,
    };
    close.addEventListener('click', closeDialog);
    overlay.addEventListener('mousedown', function (event) { if (event.target === overlay) closeDialog(); });
    runAll.addEventListener('click', function () { runQueue(state.rows.filter(canCheck)); });
    runIssues.addEventListener('click', function () {
      runQueue(state.rows.filter(function (row) { return canCheck(row) && baseStatus(row) !== 'healthy'; }));
    });
    refresh.addEventListener('click', function () { load(); });
  }

  function open(options) {
    options = options || {};
    ensureModal();
    focusBefore = options.opener || document.activeElement;
    onCloseCallback = typeof options.onClose === 'function' ? options.onClose : null;
    state.focusBotId = typeof options.botId === 'string' && options.botId.length > 0 && options.botId.length <= 200
      ? options.botId : '';
    dom.overlay.hidden = false;
    dom.overlay.setAttribute('aria-hidden', 'false');
    setProgress('');
    var loaded = load();
    if (options.autoRun === 'all' || options.autoRun === 'issues') {
      var mode = options.autoRun;
      Promise.resolve(loaded).then(function () {
        if (!dom.overlay || dom.overlay.hidden) return;
        if (mode === 'issues') {
          runQueue(state.rows.filter(function (row) { return canCheck(row) && baseStatus(row) !== 'healthy'; }));
        } else {
          runQueue(state.rows.filter(canCheck));
        }
      });
    }
    if (!keyHandler) {
      keyHandler = function (event) {
        if (event.key === 'Escape' && dom.overlay && !dom.overlay.hidden) {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeDialog();
        }
      };
      document.addEventListener('keydown', keyHandler);
    }
    setTimeout(function () { if (dom.close) dom.close.focus(); }, 0);
  }

  root.OpenBotHealthCenter = { open: open, close: closeDialog };
})(typeof window === 'object' ? window : this);
