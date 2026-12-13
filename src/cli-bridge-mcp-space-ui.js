'use strict';

const { buildAvatarAssets } = require('./cli-bridge-mcp-avatars');
const {
  normalizeUiSkin,
  renderSkinTriggerHtml,
  renderSkinMenuHtml,
  sharedStyles,
  sharedBridgeScript,
  sharedSkinScript,
  sharedAvatarScript,
  sharedMarkdownScript,
  avatarDefinitions,
} = require('./cli-bridge-mcp-ui');
const { spaceWorkspaceStyles } = require('./cli-bridge-mcp-space-ui-css');

const SPACE_WORKSPACE_URI = 'ui://openbot/space-workspace';

function buildSpaceWorkspaceHtml(options = {}) {
  const activeSkin = normalizeUiSkin(options && options.initialSkin);
  return `<!doctype html>
<html lang="zh-CN" data-skin="${activeSkin}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bot Studio Space Workspace</title>
<style>${sharedStyles()}${buildAvatarAssets().css}${spaceWorkspaceStyles()}</style>
</head>
<body>
${avatarDefinitions()}
<main class="app-shell">
<section id="space-surface" class="space-surface is-compact">
  <div id="stream-bar" class="stream-bar" hidden aria-hidden="true"></div>
  <header class="header-bar">
    <div class="header-copy">
      <div class="space-title-row">
        <h1 id="space-title" class="header-title">空间协作台</h1>
        <span id="space-kind-pill" class="pill">个人空间</span>
        <span id="space-counts" class="space-counts">0 位成员 · 0 执行中</span>
      </div>
      <p id="space-desc" class="header-sub" role="status">等待宿主传入空间概览…</p>
    </div>
    <div class="toolbar">
      <span id="sync-state" class="pill" hidden><span class="live-dot"></span><span>状态已核对</span></span>
      ${renderSkinTriggerHtml(activeSkin)}
      <button id="btn-space-mode" type="button" class="btn primary" aria-pressed="true">简洁模式</button>
      <button id="btn-refresh" type="button" class="btn" disabled>刷新</button>
    </div>
    <div id="header-progress" class="header-progress" hidden aria-hidden="true"><span id="header-progress-fill" class="header-progress-fill"></span></div>
  </header>
  ${renderSkinMenuHtml(activeSkin)}
  <div id="error-box" class="error-banner" hidden role="alert"></div>
  <section id="members-rail" class="members-rail" aria-label="空间成员" hidden></section>
  <div class="space-tabs" role="tablist" aria-label="空间视图">
    <button id="tab-btn-thread" type="button" class="space-tab" role="tab" aria-selected="true" aria-controls="panel-thread"><span>群聊动态</span><span id="tab-count-thread" class="tab-count">0</span></button>
    <button id="tab-btn-tasks" type="button" class="space-tab" role="tab" aria-selected="false" aria-controls="panel-tasks"><span>协同任务</span><span id="tab-count-tasks" class="tab-count">0</span></button>
    <button id="tab-btn-wiki" type="button" class="space-tab" role="tab" aria-selected="false" aria-controls="panel-wiki"><span>共享知识</span><span id="tab-count-wiki" class="tab-count">0</span></button>
  </div>
  <section id="panel-thread" class="space-panel" role="tabpanel" aria-labelledby="tab-btn-thread">
    <div class="thread-toolbar">
      <span id="thread-meta" class="header-sub">按消息序号实时同步</span>
      <button id="btn-load-older" type="button" class="btn-text-link" hidden>查看更早消息</button>
    </div>
    <div id="thread-list" class="thread-list" aria-live="polite"></div>
    <div class="composer-box">
      <textarea id="composer-input" class="composer-input" rows="2" placeholder="在空间群聊发送消息（支持 [@Name](#member:id)）…" aria-label="群聊消息输入"></textarea>
      <div class="composer-controls">
        <select id="composer-target" class="composer-target" aria-label="指定回复成员"><option value="">仅发群聊（不指定成员）</option></select>
        <button id="btn-post-msg" type="button" class="btn primary">发送消息</button>
      </div>
    </div>
  </section>
  <section id="panel-tasks" class="space-panel" role="tabpanel" aria-labelledby="tab-btn-tasks" hidden>
    <div id="task-list" class="space-task-grid" aria-live="polite"></div>
    <div id="task-inspector" class="space-inspector" hidden></div>
  </section>
  <section id="panel-wiki" class="space-panel" role="tabpanel" aria-labelledby="tab-btn-wiki" hidden>
    <div class="wiki-search-row">
      <input id="wiki-search-input" type="search" class="search-input" placeholder="搜索空间共享知识…" aria-label="搜索共享知识">
      <button id="btn-wiki-search" type="button" class="btn primary">搜索</button>
    </div>
    <div id="wiki-list" class="wiki-grid" aria-live="polite"></div>
    <div id="wiki-reader" class="wiki-reader" hidden></div>
  </section>
</section>
</main>
<script>
(function() {
  'use strict';
  ${sharedBridgeScript()}
  ${sharedSkinScript()}
  ${sharedAvatarScript()}
  var STATUS_LABELS = {
    queued: { text: '排队中', tone: 'warn' },
    running: { text: '执行中', tone: 'accent' },
    completed: { text: '已完成', tone: 'ok' },
    failed: { text: '执行失败', tone: 'danger' },
    canceled: { text: '已取消', tone: 'warn' },
    unknown: { text: '结果待核对', tone: 'warn' },
    'wait-timeout': { text: '等待超时', tone: 'warn' }
  };
  var ACTIVE_STATUSES = { queued: true, running: true, 'wait-timeout': true };
  var state = {
    spaceId: '', space: null, members: [], messages: [], nextSeq: 0, hasMore: false,
    tasks: [], wikiPages: [], wikiQuery: '', activeWikiPage: null,
    inspectedTaskId: '', activeTab: 'thread', userPickedTab: false,
    compact: true, selectedTargetBot: '', busy: false, posting: false,
    polling: false, lastPollAt: 0, composerFocused: false, lastTypingAt: 0,
    error: '', timerNodes: [], skin: 'studio', skinMenuOpen: false, userPickedSkin: false,
    syncNote: ''
  };
  var skinCtrl = createSkinController(state);
  var surfaceEl = document.getElementById('space-surface');
  var titleEl = document.getElementById('space-title');
  var kindPillEl = document.getElementById('space-kind-pill');
  var countsEl = document.getElementById('space-counts');
  var descEl = document.getElementById('space-desc');
  var syncEl = document.getElementById('sync-state');
  var modeBtnEl = document.getElementById('btn-space-mode');
  var refreshBtnEl = document.getElementById('btn-refresh');
  var streamEl = document.getElementById('stream-bar');
  var headerProgressEl = document.getElementById('header-progress');
  var headerProgressFillEl = document.getElementById('header-progress-fill');
  var errorEl = document.getElementById('error-box');
  var membersRailEl = document.getElementById('members-rail');
  var tabBtns = {
    thread: document.getElementById('tab-btn-thread'),
    tasks: document.getElementById('tab-btn-tasks'),
    wiki: document.getElementById('tab-btn-wiki')
  };
  var tabCounts = {
    thread: document.getElementById('tab-count-thread'),
    tasks: document.getElementById('tab-count-tasks'),
    wiki: document.getElementById('tab-count-wiki')
  };
  var panels = {
    thread: document.getElementById('panel-thread'),
    tasks: document.getElementById('panel-tasks'),
    wiki: document.getElementById('panel-wiki')
  };
  var threadMetaEl = document.getElementById('thread-meta');
  var loadOlderBtnEl = document.getElementById('btn-load-older');
  var threadListEl = document.getElementById('thread-list');
  var composerInputEl = document.getElementById('composer-input');
  var composerTargetEl = document.getElementById('composer-target');
  var postBtnEl = document.getElementById('btn-post-msg');
  var taskListEl = document.getElementById('task-list');
  var taskInspectorEl = document.getElementById('task-inspector');
  var wikiSearchInputEl = document.getElementById('wiki-search-input');
  var wikiSearchBtnEl = document.getElementById('btn-wiki-search');
  var wikiListEl = document.getElementById('wiki-list');
  var wikiReaderEl = document.getElementById('wiki-reader');

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (node && typeof node.addEventListener !== 'function') node.addEventListener = function() {};
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function now() { return Date.now(); }
  function makeUuidV4() {
    var bytes = new Array(16);
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
      var buf = new Uint8Array(16);
      crypto.getRandomValues(buf);
      for (var i = 0; i < 16; i++) bytes[i] = buf[i];
    } else {
      for (var j = 0; j < 16; j++) bytes[j] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = [];
    for (var k = 0; k < 16; k++) {
      var h = bytes[k].toString(16);
      hex.push(h.length < 2 ? '0' + h : h);
    }
    return hex.slice(0, 4).join('') + '-' + hex.slice(4, 6).join('') + '-' + hex.slice(6, 8).join('') + '-' + hex.slice(8, 10).join('') + '-' + hex.slice(10, 16).join('');
  }
  function formatClock(ms) {
    ms = Math.max(0, Number.isFinite(ms) ? ms : 0);
    var tenths = Math.floor(ms / 100);
    var totalSeconds = Math.floor(tenths / 10);
    var seconds = totalSeconds % 60;
    var minutes = Math.floor(totalSeconds / 60) % 60;
    var hours = Math.floor(totalSeconds / 3600);
    function two(n) { return n < 10 ? '0' + n : String(n); }
    return (hours ? two(hours) + ':' : '') + two(minutes) + ':' + two(seconds) + '.' + (tenths % 10);
  }
  function formatTime(value) {
    if (!Number.isFinite(value)) return '等待回执';
    try { return new Date(value).toLocaleTimeString(); } catch (_) { return String(value); }
  }
  function statusMeta(task) {
    return STATUS_LABELS[task && task.status] || { text: String((task && task.status) || '已受理'), tone: 'warn' };
  }
  function isTaskActive(task) {
    return Boolean(task && ACTIVE_STATUSES[task.status || 'queued']);
  }
  function isSpaceActive() {
    if (state.tasks.some(isTaskActive)) return true;
    return state.members.some(function(m) { return Boolean(m && m.running); });
  }
  ${sharedMarkdownScript()}
  function splitTextWithMentions(str, mentions) {
    var parts = [];
    var mentionRe = /\\[@([^\\[\\]\\r\\n]+?)\\]\\(#member:([A-Za-z0-9][A-Za-z0-9_-]{0,79})\\)|\\[@here\\]\\(#here\\)/g;
    var last = 0;
    var m;
    while ((m = mentionRe.exec(str)) !== null) {
      if (m.index > last) parts.push({ mention: false, text: str.slice(last, m.index) });
      if (m[1]) parts.push({ mention: true, id: m[2], label: '@' + m[1] });
      else parts.push({ mention: true, id: 'here', label: '@here' });
      last = mentionRe.lastIndex;
    }
    if (last < str.length) parts.push({ mention: false, text: str.slice(last) });
    if (parts.length === 1 && !parts[0].mention && Array.isArray(mentions) && mentions.length) {
      var labels = mentions.filter(function(item) { return item && item.label; });
      if (labels.length) {
        var matched = [];
        var remaining = str;
        var pos = 0;
        var tokens = labels.map(function(item) { return { token: '@' + String(item.label).replace(/^@/, ''), id: item.id || 'here' }; })
          .sort(function(a, b) { return b.token.length - a.token.length; });
        while (pos < remaining.length) {
          var hit = null;
          for (var i = 0; i < tokens.length; i++) {
            var idx = remaining.indexOf(tokens[i].token, pos);
            if (idx >= 0 && (!hit || idx < hit.idx)) hit = { idx: idx, token: tokens[i].token, id: tokens[i].id };
          }
          if (!hit) { matched.push({ mention: false, text: remaining.slice(pos) }); break; }
          if (hit.idx > pos) matched.push({ mention: false, text: remaining.slice(pos, hit.idx) });
          matched.push({ mention: true, id: hit.id, label: hit.token });
          pos = hit.idx + hit.token.length;
        }
        if (matched.length) return matched;
      }
    }
    return parts;
  }
  function hydrateMentionsInNode(node, mentions) {
    if (!node) return;
    var tag = String(node.tagName || '').toUpperCase();
    if (tag === 'PRE' || tag === 'CODE') return;
    var kids = [];
    var rawKids = node.childNodes || node.children || [];
    for (var i = 0; i < rawKids.length; i++) kids.push(rawKids[i]);
    for (var j = 0; j < kids.length; j++) {
      var child = kids[j];
      var isText = child && child.nodeType === 3;
      var isPlainSpan = child && String(child.tagName || '').toUpperCase() === 'SPAN' && !child.className && (!child.children || child.children.length === 0);
      if (isText || isPlainSpan) {
        var rawText = child.textContent || '';
        var segments = splitTextWithMentions(rawText, mentions);
        if (segments.some(function(seg) { return seg.mention; })) {
          if (isText && typeof document.createTextNode === 'function' && typeof node.insertBefore === 'function' && typeof node.removeChild === 'function') {
            segments.forEach(function(seg) {
              if (seg.mention) {
                var chip = el('span', 'mention-chip', seg.label);
                chip.setAttribute('data-mention-id', seg.id);
                node.insertBefore(chip, child);
              } else if (seg.text) {
                node.insertBefore(document.createTextNode(seg.text), child);
              }
            });
            node.removeChild(child);
          } else if (isPlainSpan) {
            child.textContent = '';
            segments.forEach(function(seg) {
              if (seg.mention) {
                var chipNode = el('span', 'mention-chip', seg.label);
                chipNode.setAttribute('data-mention-id', seg.id);
                child.appendChild(chipNode);
              } else if (seg.text) {
                child.appendChild(el('span', '', seg.text));
              }
            });
          }
        }
      } else if (child) {
        hydrateMentionsInNode(child, mentions);
      }
    }
  }
  function renderMessageBody(target, text, mentions) {
    renderMarkdownInto(target, text || '');
    hydrateMentionsInNode(target, mentions);
  }
  function memberById(id) {
    for (var i = 0; i < state.members.length; i++) {
      if (state.members[i] && state.members[i].id === id) return state.members[i];
    }
    return null;
  }
  function extractSpacePayload(raw) {
    var extracted = extractToolPayload(raw);
    if (extracted) return extracted;
    if (!raw || typeof raw !== 'object') return null;
    var env = raw.toolResult && typeof raw.toolResult === 'object' ? raw.toolResult : (raw.result && typeof raw.result === 'object' ? raw.result : raw);
    if (env && (env.space || Array.isArray(env.messages) || Array.isArray(env.members) || Array.isArray(env.pages) || env.page || Array.isArray(env.tasks) || typeof env.view === 'string')) {
      return { data: env, isError: env.isError === true || raw.isError === true, rawText: '' };
    }
    return null;
  }
  function mergeMessages(incoming, posted, replace) {
    var byKey = {};
    var order = [];
    function add(msg) {
      if (!msg || typeof msg !== 'object') return;
      var k = msg.seq !== undefined && msg.seq !== null ? 'seq:' + msg.seq : (msg.id ? 'id:' + msg.id : '');
      if (!k) return;
      if (!byKey[k]) order.push(k);
      byKey[k] = msg;
    }
    if (!replace) state.messages.forEach(add);
    if (Array.isArray(incoming)) incoming.forEach(add);
    if (posted && typeof posted === 'object') add(posted);
    var merged = order.map(function(k) { return byKey[k]; });
    merged.sort(function(a, b) {
      var sa = Number.isFinite(a.seq) ? a.seq : 0;
      var sb = Number.isFinite(b.seq) ? b.seq : 0;
      if (sa !== sb) return sa - sb;
      return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
    });
    state.messages = merged;
  }
  function mergeTasks(incoming, single) {
    var list = Array.isArray(incoming) ? incoming.slice() : state.tasks.slice();
    if (single && typeof single === 'object') {
      var matched = false;
      for (var i = 0; i < list.length; i++) {
        if ((single.id && list[i].id === single.id) || (single.requestId && list[i].requestId === single.requestId)) {
          list[i] = Object.assign({}, list[i], single);
          matched = true;
          break;
        }
      }
      if (!matched) list.unshift(single);
    }
    state.tasks = list;
  }

  function applySpacePayload(data) {
    if (!data || typeof data !== 'object') return;
    if (!state.userPickedSkin && typeof data.uiSkin === 'string') skinCtrl.applySkin(data.uiSkin);
    if (data.space && typeof data.space === 'object') {
      var nextId = data.space.id || '';
      if (nextId && state.spaceId && nextId !== state.spaceId) {
        state.messages = []; state.nextSeq = 0; state.hasMore = false;
        state.tasks = []; state.wikiPages = []; state.activeWikiPage = null;
        state.inspectedTaskId = ''; state.selectedTargetBot = '';
      }
      if (nextId) state.spaceId = nextId;
      state.space = data.space;
    }
    if (Array.isArray(data.members)) state.members = data.members;
    if (Array.isArray(data.messages) || (data.posted && typeof data.posted === 'object')) {
      mergeMessages(data.messages, data.posted, false);
    }
    if (Number.isFinite(data.nextSeq)) state.nextSeq = Math.max(state.nextSeq, data.nextSeq);
    if (typeof data.hasMore === 'boolean') state.hasMore = data.hasMore;
    if (Array.isArray(data.tasks) || (data.task && typeof data.task === 'object')) {
      mergeTasks(data.tasks, data.task);
    }
    if (Array.isArray(data.wiki)) state.wikiPages = data.wiki;
    if (Array.isArray(data.pages)) state.wikiPages = data.pages;
    if (typeof data.query === 'string') state.wikiQuery = data.query;
    if (data.page && typeof data.page === 'object') state.activeWikiPage = data.page;
    if (!state.userPickedTab && typeof data.view === 'string') {
      if (data.view === 'tasks') state.activeTab = 'tasks';
      else if (data.view === 'wiki') state.activeTab = 'wiki';
      else if (data.view === 'messages' || data.view === 'overview') state.activeTab = 'thread';
    }
  }
  function renderMembers() {
    if (!membersRailEl) return;
    membersRailEl.replaceChildren();
    membersRailEl.hidden = state.members.length === 0;
    var selectedValue = state.selectedTargetBot;
    if (composerTargetEl) {
      var prev = composerTargetEl.value;
      composerTargetEl.replaceChildren();
      var defaultOpt = el('option', '', '仅发群聊（不指定成员）');
      defaultOpt.value = '';
      composerTargetEl.appendChild(defaultOpt);
      state.members.forEach(function(m) {
        if (!m || !m.id) return;
        var opt = el('option', '', (m.name || m.id) + (m.unavailableReason ? ' (不可用)' : ''));
        opt.value = m.id;
        composerTargetEl.appendChild(opt);
      });
      var valid = selectedValue || prev;
      composerTargetEl.value = state.members.some(function(m) { return m && m.id === valid; }) ? valid : '';
      state.selectedTargetBot = composerTargetEl.value;
    }
    state.members.forEach(function(m) {
      if (!m) return;
      var btn = el('button', 'member-pill' + (state.selectedTargetBot === m.id ? ' is-targeted' : '') + (m.unavailableReason ? ' is-unavailable' : ''));
      btn.type = 'button';
      btn.setAttribute('data-member-id', m.id || '');
      btn.setAttribute('aria-pressed', String(state.selectedTargetBot === m.id));
      var av = el('span', '');
      av.innerHTML = avatarHtml(m, { active: Boolean(m.running) });
      btn.appendChild(av);
      btn.appendChild(el('span', 'member-pill-name', m.name || m.id || '成员'));
      if (m.role === 'leader') btn.appendChild(el('span', 'member-role-badge', 'Leader'));
      else if (m.role === 'primary') btn.appendChild(el('span', 'member-role-badge', '主控'));
      var metaText = m.unavailableReason || [m.harness, m.model].filter(Boolean).join(' · ');
      if (metaText) btn.appendChild(el('span', 'member-meta-note', metaText));
      btn.addEventListener('click', function() {
        state.selectedTargetBot = state.selectedTargetBot === m.id ? '' : m.id;
        if (composerTargetEl) composerTargetEl.value = state.selectedTargetBot;
        renderMembers();
        if (composerInputEl && typeof composerInputEl.focus === 'function') composerInputEl.focus();
      });
      membersRailEl.appendChild(btn);
    });
  }
  function renderThread() {
    if (!threadListEl) return;
    threadListEl.replaceChildren();
    if (loadOlderBtnEl) loadOlderBtnEl.hidden = !state.hasMore;
    if (threadMetaEl) {
      threadMetaEl.textContent = state.messages.length
        ? '已同步 ' + state.messages.length + ' 条消息 · 游标 #' + state.nextSeq
        : '按消息序号实时同步';
    }
    if (!state.messages.length) {
      threadListEl.appendChild(el('div', 'empty-card', '暂无群聊消息，发送第一条消息开始空间协同。'));
      return;
    }
    state.messages.forEach(function(msg) {
      if (!msg) return;
      var isOwner = msg.authorType === 'owner';
      var multiline = typeof msg.text === 'string' && msg.text.indexOf('\\n') >= 0;
      var card = el('article', 'msg-card' + (isOwner ? ' is-owner' : '') + (multiline ? ' is-has-multiline' : ''));
      card.setAttribute('data-msg-seq', String(msg.seq || 0));
      var head = el('div', 'msg-head');
      var authorWrap = el('div', 'msg-author-wrap');
      var member = memberById(msg.authorId);
      if (member || msg.authorType === 'bot') {
        var av = el('span', '');
        av.innerHTML = avatarHtml(member || { id: msg.authorId, name: msg.authorName }, { active: Boolean(member && member.running) });
        authorWrap.appendChild(av);
      } else {
        authorWrap.appendChild(el('span', 'pill ' + (isOwner ? 'accent' : ''), isOwner ? '群主' : '外部'));
      }
      authorWrap.appendChild(el('span', 'msg-author', msg.authorName || msg.authorId || '成员'));
      if (msg.callerName) authorWrap.appendChild(el('span', 'pill', msg.callerName));
      head.appendChild(authorWrap);
      var meta = el('div', 'msg-meta');
      if (Number.isFinite(msg.seq)) meta.appendChild(el('span', 'msg-seq-chip', '#' + msg.seq));
      meta.appendChild(el('span', '', formatTime(msg.createdAt)));
      head.appendChild(meta);
      card.appendChild(head);
      var body = el('div', 'msg-body');
      renderMessageBody(body, msg.text || '', msg.mentions);
      card.appendChild(body);
      threadListEl.appendChild(card);
    });
  }
  function renderTasks() {
    if (!taskListEl || !taskInspectorEl) return;
    taskListEl.replaceChildren();
    taskInspectorEl.replaceChildren();
    taskListEl.className = 'space-task-grid' + (state.tasks.length <= 1 ? ' single' : '');
    if (!state.tasks.length) {
      taskInspectorEl.hidden = true;
      taskListEl.appendChild(el('div', 'empty-card', '当前空间暂无协同任务。'));
      return;
    }
    var inspected = null;
    state.tasks.forEach(function(task, idx) {
      if (!task) return;
      var active = isTaskActive(task);
      var meta = statusMeta(task);
      var isInspected = state.inspectedTaskId && state.inspectedTaskId === task.id;
      if (isInspected) inspected = task;
      var card = el('article', 'space-task-card' + (isInspected ? ' is-selected' : '') + (active ? ' is-active' : ''));
      card.setAttribute('data-task-id', task.id || '');
      card.setAttribute('data-tone', meta.tone);
      var head = el('div', 'task-card-head');
      var av = el('span', '');
      av.innerHTML = avatarHtml({ id: task.botId, name: task.botName, avatar: task.avatar, agentId: task.agentId, harness: task.harness, model: task.model }, { active: active, status: task.status });
      head.appendChild(av);
      var copy = el('div', 'task-card-copy');
      copy.appendChild(el('h2', 'task-bot', task.botName || task.botId || 'Bot'));
      var engine = [task.harness || task.agentId, task.model].filter(Boolean).join(' · ');
      if (engine) copy.appendChild(el('span', 'task-engine', engine));
      head.appendChild(copy);
      var sg = el('div', 'task-status-group');
      sg.appendChild(el('span', 'pill ' + meta.tone, meta.text));
      var endMs = !active && Number.isFinite(task.updatedAt) ? task.updatedAt : now();
      var startMs = Number.isFinite(task.createdAt) ? task.createdAt : endMs;
      var timerEl = el('span', 'task-duration', formatClock(endMs - startMs));
      state.timerNodes.push({ node: timerEl, task: task });
      sg.appendChild(timerEl);
      var ord = idx + 1;
      sg.appendChild(el('span', 'card-ordinal', ord < 10 ? '0' + ord : String(ord)));
      head.appendChild(sg);
      card.appendChild(head);
      var preview = (task.result && typeof task.result.text === 'string' && task.result.text)
        || (typeof task.result === 'string' && task.result)
        || task.error
        || (active ? '正在执行空间任务…' : '暂无文本输出');
      card.appendChild(el('p', 'task-preview', preview));
      var foot = el('div', 'space-task-card-foot');
      var dotTone = active ? 'is-active' : task.status === 'completed' ? 'is-completed' : task.status === 'failed' ? 'is-failed' : 'is-warn';
      var matrix = el('div', 'dot-matrix ' + dotTone);
      matrix.setAttribute('aria-hidden', 'true');
      for (var d = 0; d < 30; d++) {
        var cell = el('span', 'dot-cell');
        if (active && cell.style && typeof cell.style.setProperty === 'function') {
          cell.style.setProperty('--dot-delay', ((d % 10) * 85 + Math.floor(d / 10) * 70) + 'ms');
        }
        matrix.appendChild(cell);
      }
      foot.appendChild(matrix);
      var toggleBtn = el('button', 'btn-text-link', isInspected ? '收起详情' : '查看详情');
      toggleBtn.type = 'button';
      toggleBtn.addEventListener('click', function() {
        state.inspectedTaskId = isInspected ? '' : (task.id || '');
        renderAll();
      });
      foot.appendChild(toggleBtn);
      card.appendChild(foot);
      taskListEl.appendChild(card);
    });
    if (!inspected) { taskInspectorEl.hidden = true; return; }
    taskInspectorEl.hidden = false;
    var iMeta = statusMeta(inspected);
    var iHead = el('div', 'space-inspector-head');
    iHead.appendChild(el('strong', '', (inspected.botName || inspected.botId || 'Bot') + ' · 任务详情'));
    var iActions = el('div', 'space-task-actions');
    iActions.appendChild(el('span', 'pill ' + iMeta.tone, iMeta.text));
    if (isTaskActive(inspected) && inspected.id) {
      var cancelBtn = el('button', 'btn danger', '取消任务');
      cancelBtn.id = 'btn-cancel-task';
      cancelBtn.type = 'button';
      cancelBtn.disabled = state.busy;
      cancelBtn.addEventListener('click', function() { invokeSpaceTool('openbot_cancel', { id: String(inspected.id) }); });
      iActions.appendChild(cancelBtn);
    }
    var closeBtn = el('button', 'btn-text-link', '收起详情');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', function() { state.inspectedTaskId = ''; renderAll(); });
    iActions.appendChild(closeBtn);
    iHead.appendChild(iActions);
    taskInspectorEl.appendChild(iHead);
    var stepsList = el('div', 'space-steps-list');
    var steps = inspected.activity && Array.isArray(inspected.activity.steps) ? inspected.activity.steps : [];
    if (steps.length) {
      steps.forEach(function(st) {
        if (!st) return;
        var row = el('div', 'trace-step-row is-' + (st.status || (isTaskActive(inspected) ? 'running' : 'completed')));
        var dot = el('span', 'trace-step-dot'); dot.setAttribute('aria-hidden', 'true');
        row.appendChild(dot);
        var copy = el('div', 'trace-step-copy');
        copy.appendChild(el('div', 'trace-step-title', st.label || st.name || '步骤'));
        if (st.summary) copy.appendChild(el('div', 'trace-step-summary', st.summary));
        row.appendChild(copy);
        row.appendChild(el('span', 'trace-step-dur', Number.isFinite(st.durationMs) ? Math.round(st.durationMs) + 'ms' : (st.status || '')));
        stepsList.appendChild(row);
      });
    } else {
      stepsList.appendChild(el('div', 'header-sub', '阶段：' + ((inspected.activity && inspected.activity.phase) || iMeta.text)));
    }
    taskInspectorEl.appendChild(stepsList);
    var mdBox = el('div', 'md-report');
    var outText = (inspected.result && typeof inspected.result.text === 'string' && inspected.result.text)
      || (typeof inspected.result === 'string' && inspected.result)
      || inspected.error || '';
    renderMarkdownInto(mdBox, outText);
    taskInspectorEl.appendChild(mdBox);
    var metaGrid = el('div', 'meta-grid');
    [['任务 ID', inspected.id], ['请求 ID', inspected.requestId]].forEach(function(pair) {
      if (!pair[1]) return;
      var mItem = el('div', 'meta-item');
      mItem.appendChild(el('span', 'meta-label', pair[0]));
      mItem.appendChild(el('span', 'meta-value mono', pair[1]));
      metaGrid.appendChild(mItem);
    });
    taskInspectorEl.appendChild(metaGrid);
  }

  function renderWiki() {
    if (!wikiListEl || !wikiReaderEl) return;
    wikiListEl.replaceChildren();
    wikiReaderEl.replaceChildren();
    if (wikiSearchInputEl && document.activeElement !== wikiSearchInputEl && wikiSearchInputEl.value !== state.wikiQuery) {
      wikiSearchInputEl.value = state.wikiQuery || '';
    }
    wikiListEl.className = 'wiki-grid' + (state.wikiPages.length <= 1 ? ' single' : '');
    if (!state.wikiPages.length) {
      wikiListEl.appendChild(el('div', 'empty-card', state.wikiQuery ? '未找到匹配的共享知识页。' : '当前空间暂无已发布的共享知识页。'));
    } else {
      state.wikiPages.forEach(function(page, idx) {
        if (!page) return;
        var selected = Boolean(state.activeWikiPage && state.activeWikiPage.id === page.id);
        var card = el('article', 'wiki-card' + (selected ? ' is-selected' : ''));
        card.setAttribute('data-wiki-id', page.id || '');
        var btn = el('button', 'wiki-card-btn');
        btn.type = 'button';
        var head = el('div', 'wiki-card-head');
        head.appendChild(el('h3', 'wiki-title', page.title || page.id));
        var badges = el('div', 'space-task-actions');
        badges.appendChild(el('span', 'pill', 'r' + (page.revision || 1)));
        var ord = idx + 1;
        badges.appendChild(el('span', 'card-ordinal', ord < 10 ? '0' + ord : String(ord)));
        head.appendChild(badges);
        btn.appendChild(head);
        if (page.excerpt) btn.appendChild(el('p', 'wiki-excerpt', page.excerpt));
        var meta = el('div', 'wiki-meta-line');
        if (page.source) meta.appendChild(el('span', '', page.source));
        if (Number.isFinite(page.updatedAt)) meta.appendChild(el('span', '', formatTime(page.updatedAt)));
        btn.appendChild(meta);
        btn.addEventListener('click', function() {
          if (!state.spaceId || !page.id) return;
          invokeSpaceTool('openbot_space_knowledge_read', { spaceId: state.spaceId, id: String(page.id) });
        });
        card.appendChild(btn);
        wikiListEl.appendChild(card);
      });
    }
    if (!state.activeWikiPage) { wikiReaderEl.hidden = true; return; }
    var activePage = state.activeWikiPage;
    wikiReaderEl.hidden = false;
    var rHead = el('div', 'wiki-reader-head');
    var rCopy = el('div', 'header-copy');
    rCopy.appendChild(el('strong', '', activePage.title || activePage.id));
    var rMeta = ['r' + (activePage.revision || 1), activePage.source, Number.isFinite(activePage.updatedAt) ? formatTime(activePage.updatedAt) : ''].filter(Boolean).join(' · ');
    if (rMeta) rCopy.appendChild(el('span', 'header-sub', rMeta));
    rHead.appendChild(rCopy);
    var closeReaderBtn = el('button', 'btn-text-link', '收起详情');
    closeReaderBtn.type = 'button';
    closeReaderBtn.addEventListener('click', function() { state.activeWikiPage = null; renderAll(); });
    rHead.appendChild(closeReaderBtn);
    wikiReaderEl.appendChild(rHead);
    var bodyBox = el('div', 'md-report');
    renderMarkdownInto(bodyBox, activePage.body || '');
    wikiReaderEl.appendChild(bodyBox);
  }
  function updateHeader() {
    var activeTasks = state.tasks.filter(isTaskActive).length;
    var runningMembers = state.members.filter(function(m) { return Boolean(m && m.running); }).length;
    var runningCount = Math.max(activeTasks, runningMembers);
    var space = state.space || {};
    if (surfaceEl) surfaceEl.className = 'space-surface' + (state.compact ? ' is-compact' : '');
    if (titleEl) titleEl.textContent = space.name || (state.spaceId ? state.spaceId : '空间协作台');
    if (kindPillEl) kindPillEl.textContent = space.kind === 'org' ? '协作空间' : '个人空间';
    if (countsEl) countsEl.textContent = state.members.length + ' 位成员 · ' + runningCount + ' 执行中';
    if (descEl) descEl.textContent = space.description || (state.spaceId ? '空间实时协作视图' : '等待宿主传入空间概览…');
    if (modeBtnEl) {
      modeBtnEl.className = 'btn' + (state.compact ? ' primary' : '');
      modeBtnEl.setAttribute('aria-pressed', String(state.compact));
      modeBtnEl.textContent = state.compact ? '简洁模式' : '详细模式';
    }
    if (refreshBtnEl) {
      refreshBtnEl.disabled = state.busy || !state.spaceId;
      refreshBtnEl.textContent = state.busy ? '同步中…' : '刷新';
    }
    if (postBtnEl) {
      postBtnEl.disabled = state.posting || !state.spaceId;
      postBtnEl.textContent = state.posting ? '发送中…' : '发送消息';
    }
    if (errorEl) { errorEl.hidden = !state.error; errorEl.textContent = state.error || ''; }
    var isBusyOrActive = state.busy || state.posting || runningCount > 0;
    if (streamEl) streamEl.hidden = !isBusyOrActive;
    if (headerProgressEl) {
      var showProg = Boolean(state.spaceId) || isBusyOrActive;
      headerProgressEl.hidden = !showProg;
      if (showProg) {
        var tone = isBusyOrActive ? ' is-active is-indeterminate' : ' is-complete';
        headerProgressEl.className = 'header-progress' + tone;
        if (headerProgressFillEl && headerProgressFillEl.style) headerProgressFillEl.style.width = isBusyOrActive ? '36%' : '100%';
      }
    }
    if (syncEl) {
      syncEl.hidden = !state.spaceId;
      syncEl.className = 'pill ' + (runningCount > 0 ? 'accent' : 'ok');
      var syncText = state.syncNote || (runningCount > 0 ? '实时同步' : '状态已核对');
      if (typeof syncEl.replaceChildren === 'function') {
        var dot = el('span', 'live-dot' + (runningCount > 0 ? ' active' : ''));
        dot.setAttribute('aria-hidden', 'true');
        syncEl.replaceChildren(dot, el('span', '', syncText));
      } else {
        syncEl.textContent = syncText;
      }
    }
    if (tabCounts.thread) tabCounts.thread.textContent = String(state.messages.length);
    if (tabCounts.tasks) tabCounts.tasks.textContent = String(state.tasks.length);
    if (tabCounts.wiki) tabCounts.wiki.textContent = String(state.wikiPages.length);
    ['thread', 'tasks', 'wiki'].forEach(function(key) {
      if (tabBtns[key]) tabBtns[key].setAttribute('aria-selected', String(state.activeTab === key));
      if (panels[key]) panels[key].hidden = state.activeTab !== key;
    });
  }
  function renderAll() {
    state.timerNodes = [];
    updateHeader();
    renderMembers();
    renderThread();
    renderTasks();
    renderWiki();
    scheduleSizeReport();
  }
  function updateTimers() {
    var t = now();
    state.timerNodes.forEach(function(item) {
      if (!item || !item.node || !item.task) return;
      var active = isTaskActive(item.task);
      var endMs = !active && Number.isFinite(item.task.updatedAt) ? item.task.updatedAt : t;
      var startMs = Number.isFinite(item.task.createdAt) ? item.task.createdAt : endMs;
      item.node.textContent = formatClock(endMs - startMs);
    });
  }
  function switchTab(tabKey, userAction) {
    if (!panels[tabKey]) return;
    state.activeTab = tabKey;
    if (userAction) state.userPickedTab = true;
    renderAll();
  }
  function invokeSpaceTool(toolName, args, opts) {
    if (state.busy && !(opts && opts.allowConcurrent)) return Promise.resolve();
    var isPost = Boolean(opts && opts.isPost);
    if (isPost) state.posting = true;
    else state.busy = true;
    state.error = '';
    renderAll();
    return callHostRpc('tools/call', { name: toolName, arguments: args }).then(function(res) {
      if (isPost) state.posting = false;
      else state.busy = false;
      state.syncNote = '';
      applyToolResult(res);
      return true;
    }).catch(function(err) {
      if (isPost) state.posting = false;
      else state.busy = false;
      state.error = String((err && err.message) || err || '请求失败');
      renderAll();
      return false;
    });
  }
  function applyToolResult(params) {
    var extracted = extractSpacePayload(params);
    if (!extracted) return;
    if (extracted.isError) {
      state.error = extracted.rawText || '空间操作返回错误。';
    } else if (extracted.data) {
      state.error = '';
      state.syncNote = '';
      applySpacePayload(extracted.data);
    } else if (extracted.rawText) {
      state.error = extracted.rawText;
    }
    renderAll();
  }
  function applyToolInput(params) {
    if (!params || typeof params !== 'object') return;
    var args = params.arguments && typeof params.arguments === 'object' ? params.arguments : params;
    if (typeof args.spaceId === 'string' && args.spaceId && !state.spaceId) {
      state.spaceId = args.spaceId;
    }
    if (typeof args.query === 'string') state.wikiQuery = args.query;
    renderAll();
  }
  function maybePoll() {
    if (!state.spaceId || state.busy || state.posting || state.polling) return;
    var activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (state.composerFocused || activeEl === composerInputEl || activeEl === wikiSearchInputEl) return;
    if (state.lastTypingAt && (now() - state.lastTypingAt) < 3000) return;
    var interval = isSpaceActive() ? 2400 : 8000;
    if ((now() - state.lastPollAt) < interval) return;
    state.polling = true;
    state.lastPollAt = now();
    var req = isSpaceActive()
      ? { name: 'openbot_space_overview', arguments: { spaceId: state.spaceId } }
      : { name: 'openbot_space_messages', arguments: { spaceId: state.spaceId, sinceSeq: state.nextSeq, limit: 50 } };
    callHostRpc('tools/call', req).then(function(res) {
      state.polling = false;
      state.syncNote = '';
      applyToolResult(res);
    }).catch(function() {
      state.polling = false;
      state.syncNote = '轮询待重试';
      updateHeader();
    });
  }
  var tabKeys = ['thread', 'tasks', 'wiki'];
  tabKeys.forEach(function(key, idx) {
    var btn = tabBtns[key];
    if (!btn) return;
    btn.addEventListener('click', function() { switchTab(key, true); });
    btn.addEventListener('keydown', function(ev) {
      if (!ev || (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight')) return;
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      var nextIdx = (idx + (ev.key === 'ArrowRight' ? 1 : 2)) % 3;
      var nextKey = tabKeys[nextIdx];
      switchTab(nextKey, true);
      if (tabBtns[nextKey] && typeof tabBtns[nextKey].focus === 'function') tabBtns[nextKey].focus();
    });
  });
  if (modeBtnEl) modeBtnEl.addEventListener('click', function() { state.compact = !state.compact; renderAll(); });
  if (refreshBtnEl) refreshBtnEl.addEventListener('click', function() {
    if (state.spaceId) invokeSpaceTool('openbot_space_overview', { spaceId: state.spaceId });
  });
  if (loadOlderBtnEl) loadOlderBtnEl.addEventListener('click', function() {
    if (state.spaceId) invokeSpaceTool('openbot_space_messages', { spaceId: state.spaceId, limit: Math.min(100, state.messages.length + 50) });
  });
  if (composerTargetEl) composerTargetEl.addEventListener('change', function() {
    state.selectedTargetBot = composerTargetEl.value || '';
    renderMembers();
  });
  if (composerInputEl) {
    composerInputEl.addEventListener('focus', function() { state.composerFocused = true; });
    composerInputEl.addEventListener('blur', function() { state.composerFocused = false; });
    composerInputEl.addEventListener('input', function() { state.lastTypingAt = now(); });
    composerInputEl.addEventListener('keydown', function(ev) {
      if (ev && ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (postBtnEl && typeof postBtnEl.click === 'function') postBtnEl.click();
      }
    });
  }
  function submitPost() {
    if (!state.spaceId || state.posting) return;
    var text = composerInputEl && typeof composerInputEl.value === 'string' ? composerInputEl.value.trim() : '';
    if (!text) return;
    var args = { spaceId: state.spaceId, text: text, requestId: makeUuidV4() };
    var target = (composerTargetEl && composerTargetEl.value) || state.selectedTargetBot;
    if (target) args.targetBot = target;
    invokeSpaceTool('openbot_space_post', args, { isPost: true, allowConcurrent: true }).then(function(ok) {
      if (ok && composerInputEl) composerInputEl.value = '';
    });
  }
  if (postBtnEl) postBtnEl.addEventListener('click', submitPost);
  function submitWikiSearch() {
    if (!state.spaceId) return;
    var q = wikiSearchInputEl && typeof wikiSearchInputEl.value === 'string' ? wikiSearchInputEl.value.trim() : '';
    invokeSpaceTool('openbot_space_knowledge_search', { spaceId: state.spaceId, query: q });
  }
  if (wikiSearchBtnEl) wikiSearchBtnEl.addEventListener('click', submitWikiSearch);
  if (wikiSearchInputEl) wikiSearchInputEl.addEventListener('keydown', function(ev) {
    if (ev && ev.key === 'Enter') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      submitWikiSearch();
    }
  });
  installHostListener({ onToolResult: applyToolResult, onToolInput: applyToolInput });
  initMcpApp('openbot-space-workspace');
  skinCtrl.syncFromHost();
  renderAll();
  if (typeof setInterval === 'function') setInterval(function() { updateTimers(); maybePoll(); }, 400);
})();
</script>
</body>
</html>`;
}

module.exports = {
  SPACE_WORKSPACE_URI,
  buildSpaceWorkspaceHtml,
};
