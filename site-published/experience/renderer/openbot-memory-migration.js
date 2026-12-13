(function (root) {
  'use strict';

  function tr(zh, en) { return root.OpenBotI18n ? root.OpenBotI18n.t(zh, en) : zh; }

  function englishCount(count, singular, plural) {
    return count + ' ' + (count === 1 ? singular : plural);
  }

  function node(tag, className, text) {
    var item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  }

  function formatWhen(value) {
    if (!value) return tr('时间未知', 'Unknown time');
    var time = Date.parse(value);
    if (!Number.isFinite(time)) return tr('时间未知', 'Unknown time');
    var delta = Date.now() - time;
    if (delta >= 0 && delta < 60 * 60 * 1000) return tr('刚刚', 'Just now');
    if (delta >= 0 && delta < 24 * 60 * 60 * 1000) return tr(Math.max(1, Math.round(delta / 3600000)) + ' 小时前', Math.max(1, Math.round(delta / 3600000)) + 'h ago');
    try {
      return new Intl.DateTimeFormat(document.documentElement.lang.startsWith('en') ? 'en' : 'zh-CN',
        { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(time));
    } catch (_) {
      return new Date(time).toLocaleString();
    }
  }

  function create(options) {
    options = options || {};
    var bridge = options.bridge;
    var rootEl = document.getElementById('mem-migrate-root');
    if (!rootEl) return null;
    if (!bridge || typeof bridge.memoryMigrationSources !== 'function') {
      var prompt = document.getElementById('mem-migrate-prompt');
      if (prompt) {
        prompt.textContent = tr('请在桌面版扫描本机会话。', 'Scan local conversations in the desktop app.');
        prompt.removeAttribute('data-i18n-zh');
        prompt.removeAttribute('data-i18n-en');
      }
      var unavailable = document.getElementById('mem-migrate-scan');
      if (unavailable) unavailable.hidden = true;
      return null;
    }
    if (rootEl.dataset.mounted === 'true') return null;
    rootEl.dataset.mounted = 'true';

    var els = {
      source: document.getElementById('mem-migrate-source'),
      provider: document.getElementById('mem-migrate-provider'),
      scan: document.getElementById('mem-migrate-scan'),
      note: document.getElementById('mem-migrate-source-note'),
      browse: document.getElementById('mem-migrate-browse'),
      list: document.getElementById('mem-migrate-list'),
      mode: document.getElementById('mem-migrate-mode'),
      existingField: document.getElementById('mem-migrate-existing-field'),
      existing: document.getElementById('mem-migrate-existing'),
      preview: document.getElementById('mem-migrate-preview'),
      count: document.getElementById('mem-migrate-count'),
      apply: document.getElementById('mem-migrate-apply'),
      status: document.getElementById('mem-migrate-status'),
      magpie: document.getElementById('mem-migrate-magpie')
    };
    if (Object.keys(els).some(function (key) { return !els[key]; })) return null;

    // Keep the visual counter available as ordinary page text, but out of the
    // live-announcement stream. Completion and selection changes have their
    // own dedicated status regions so the source count is not announced twice.
    els.count.removeAttribute('role');
    els.count.setAttribute('aria-live', 'off');
    els.status.setAttribute('aria-atomic', 'true');
    var selectionAnnouncement = document.createElement('span');
    selectionAnnouncement.className = 'mem-migrate-selection-announcement';
    selectionAnnouncement.setAttribute('role', 'status');
    selectionAnnouncement.setAttribute('aria-live', 'polite');
    selectionAnnouncement.setAttribute('aria-atomic', 'true');
    rootEl.appendChild(selectionAnnouncement);

    var state = {
      busy: false,
      sources: [],
      sessions: [],
      selected: new Set(),
      providers: [],
      providerId: '',
      model: '',
      sourceId: '',
      previewId: '',
      previewRequest: 0
    };
    var bulkCheckbox = null;
    var sessionCheckboxes = new Map();
    var previewButtons = new Map();

    function setStatus(message, kind, visuallyHidden) {
      els.status.textContent = message || '';
      els.status.classList.toggle('is-error', kind === 'error');
      els.status.classList.toggle('is-warning', kind === 'warning');
      els.status.classList.toggle('is-ok', kind === 'ok');
      els.status.classList.toggle('is-sr-only', Boolean(message) && visuallyHidden === true);
    }

    function announceSelection(change) {
      var count = state.selected.size;
      if (!count) {
        selectionAnnouncement.textContent = tr('已清除会话选择。', 'Selection cleared.');
        return;
      }
      if (change && change.type === 'session') {
        selectionAnnouncement.textContent = change.selected
          ? tr('已选择“' + change.title + '”。当前已选 ' + count + ' 个会话。', 'Selected "' + change.title + '". ' + count + ' selected.')
          : tr('已取消选择“' + change.title + '”。当前已选 ' + count + ' 个会话。', 'Unselected "' + change.title + '". ' + count + ' selected.');
        return;
      }
      var limited = state.sessions.length > 20;
      selectionAnnouncement.textContent = change && change.selected
        ? (limited
          ? tr('已选择最近 20 个会话。', 'Selected the 20 most recent conversations.')
          : tr('已选择全部会话。', 'Selected all conversations.')) + ' ' + tr('当前已选 ' + count + ' 个。', count + ' selected.')
        : tr('已清除会话选择。', 'Selection cleared.');
    }

    function setPhase(phase) {
      rootEl.dataset.phase = phase;
      var ready = phase === 'ready';
      var promptEl = document.getElementById('mem-migrate-prompt');
      if (promptEl) promptEl.hidden = phase !== 'idle';
      rootEl.querySelectorAll('.mem-migrate-toolbar .mem-migrate-field').forEach(function (el) {
        el.hidden = !ready;
      });
      els.scan.hidden = false;
      els.scan.textContent = phase === 'scanning' ? tr('正在扫描…', 'Scanning…')
        : phase === 'error' ? tr('重试扫描', 'Retry scan')
        : phase === 'idle' ? tr('扫描会话', 'Scan conversations') : tr('重新扫描', 'Rescan');
      if (!ready) {
        els.magpie.hidden = true;
        els.magpie.textContent = '';
        els.note.textContent = '';
      }
      syncApply();
    }

    function setMark(id, mark) {
      var slot = document.getElementById(id);
      if (!slot) return;
      slot.replaceChildren();
      if (mark) slot.appendChild(mark);
      slot.hidden = !mark;
    }

    function syncTargetIdentity() {
      var target = els.mode.value === 'existing' && targetBots().find(function (bot) { return bot.id === els.existing.value; });
      var brand = root.OpenBotAgentBrand;
      setMark('mem-migrate-bot-mark', target && brand && brand.createBotAgentIdentity(document, {
        bot: target, showBotName: false
      }));
    }

    function setBusy(busy) {
      state.busy = busy;
      rootEl.dataset.busy = busy ? 'true' : 'false';
      els.browse.setAttribute('aria-busy', String(busy));
      els.scan.disabled = busy;
      els.source.disabled = busy || !state.sourceId;
      els.provider.disabled = busy || !state.providers.length;
      els.mode.disabled = busy;
      els.existing.disabled = busy;
      if (bulkCheckbox) bulkCheckbox.disabled = busy;
      sessionCheckboxes.forEach(function (checkbox) { checkbox.disabled = busy; });
      previewButtons.forEach(function (button) { button.disabled = busy; });
      syncApply();
    }

    function syncApply() {
      var mode = els.mode.value;
      var needsBot = mode === 'existing';
      var tooMany = state.selected.size > 20;
      els.existingField.hidden = !needsBot;
      rootEl.querySelectorAll('.mem-migrate-target,.mem-migrate-actions').forEach(function (el) {
        el.hidden = rootEl.dataset.phase !== 'ready' || !state.sessions.length;
      });
      var ready = !state.busy && state.selected.size > 0 && !tooMany && (!needsBot || !!els.existing.value);
      els.apply.disabled = !ready;
      els.apply.textContent = state.selected.size
        ? tr('导入所选 · ' + state.selected.size + ' 个', 'Import ' + state.selected.size + ' selected')
        : tr('导入所选', 'Import selected');
      els.count.textContent = state.sessions.length
        ? tr('共 ' + state.sessions.length + ' 个会话，已选 ' + state.selected.size + ' 个' +
          (tooMany ? '（一次最多导入 20 个）' : ''),
          englishCount(state.sessions.length, 'conversation', 'conversations') + ' · ' + state.selected.size + ' selected' +
          (tooMany ? ' (max 20 per import)' : ''))
        : '';
    }

    function fillSources() {
      els.source.replaceChildren();
      state.sources.forEach(function (source) {
        var label = source.label;
        if (Number.isFinite(source.sessionCount)) label += ' · ' + tr(source.sessionCount + ' 个会话', englishCount(source.sessionCount, 'conversation', 'conversations'));
        if (source.status === 'missing') label += tr(' · 未检测到', ' · not found');
        else if (source.status === 'unavailable') label += tr(' · 无法读取', ' · unreadable');
        else if (source.status === 'empty') label += tr(' · 无会话', ' · empty');
        var option = new Option(label, source.id);
        option.disabled = source.status === 'missing' || source.status === 'unavailable';
        els.source.add(option);
      });
      var readable = state.sources.filter(function (source) { return source.status !== 'missing' && source.status !== 'unavailable'; });
      var preferred = readable.find(function (source) { return source.id === state.sourceId; }) ||
        readable.find(function (source) { return source.kind === 'grok-bot' && source.sessionCount > 0; }) ||
        readable.find(function (source) { return source.sessionCount > 0; }) ||
        readable.find(function (source) { return source.status !== 'empty'; }) ||
        readable[0];
      if (preferred) els.source.value = preferred.id;
      else {
        els.source.prepend(new Option(tr('无可读取来源', 'No readable sources'), ''));
        els.source.value = '';
      }
      setNote();
    }

    function fillProviders(activeProfileId) {
      els.provider.replaceChildren();
      if (!state.providers.length) {
        els.provider.add(new Option(tr('未配置模型连接', 'No model connection'), ''));
      }
      state.providers.forEach(function (provider) {
        els.provider.add(new Option(provider.name + (provider.model ? ' · ' + provider.model : ''), provider.id));
      });
      var preferred = activeProfileId && state.providers.some(function (p) { return p.id === activeProfileId; })
        ? activeProfileId : (state.providers[0] && state.providers[0].id) || '';
      if (preferred) els.provider.value = preferred;
      state.providerId = els.provider.value;
      syncProvider();
      els.provider.disabled = state.busy || !state.providers.length;
    }

    function syncProvider() {
      var provider = state.providers.find(function (row) { return row.id === els.provider.value; });
      state.providerId = els.provider.value;
      state.model = provider ? provider.model : '';
    }

    function setNote() {
      var source = state.sources.find(function (row) { return row.id === els.source.value; });
      state.sourceId = els.source.value;
      var brand = root.OpenBotAgentBrand;
      var agentId = source && (source.kind === 'grok-bot' ? 'grok' : source.detail || source.sourceType || source.id);
      setMark('mem-migrate-source-mark', source && brand && brand.createClientMark(document, agentId, {size:16}));
      if (!source) { els.note.textContent = ''; return; }
      var detail = source.kind === 'grok-bot'
        ? tr('只读取本机 Grok Bot 的会话副本，不修改原应用。', 'Reads local Grok Bot conversation replicas without changing the original app.')
        : tr('只读访问，导入不会修改原始会话。', 'Read only. Importing leaves the original conversations unchanged.');
      if (source.status === 'missing') detail = tr('没有找到这个来源的数据目录。', 'This source directory was not found.');
      if (source.status === 'empty') detail = tr('来源存在，但没有可导入的会话。', 'The source exists but has no importable conversations.');
      if (source.status === 'partial') detail += tr(' · 部分内容可能无法读取', ' · some content may be unreadable');
      els.note.textContent = detail;
    }

    function syncBulkSelection() {
      if (!bulkCheckbox) return;
      var recent = state.sessions.slice(0, 20);
      bulkCheckbox.checked = state.selected.size === recent.length && recent.every(function (row) { return state.selected.has(row.id); });
      bulkCheckbox.indeterminate = state.selected.size > 0 && !bulkCheckbox.checked;
    }

    function renderSessions() {
      els.list.replaceChildren();
      bulkCheckbox = null;
      sessionCheckboxes.clear();
      previewButtons.clear();
      els.list.hidden = !state.sessions.length;
      if (!state.sessions.length) return;
      var head = node('div', 'mem-session-head');
      var all = node('label', 'mem-session-all');
      bulkCheckbox = document.createElement('input');
      bulkCheckbox.type = 'checkbox';
      bulkCheckbox.disabled = state.busy;
      bulkCheckbox.addEventListener('change', function () {
        state.selected.clear();
        if (bulkCheckbox.checked) {
          state.sessions.slice(0, 20).forEach(function (row) { state.selected.add(row.id); });
        }
        sessionCheckboxes.forEach(function (checkbox, id) { checkbox.checked = state.selected.has(id); });
        syncBulkSelection();
        syncApply();
        announceSelection({ type: 'bulk', selected: bulkCheckbox.checked });
      });
      all.appendChild(bulkCheckbox);
      all.appendChild(node('span', '', state.sessions.length > 20 ? tr('选中最近 20 个', 'Select 20 most recent') : tr('全选', 'Select all')));
      head.appendChild(all);
      head.appendChild(node('span', 'mem-session-head-note', tr('会话按最近更新时间排序', 'Most recent first')));
      els.list.appendChild(head);
      state.sessions.forEach(function (session, index) {
        var row = node('div', 'mem-session');
        var checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.id = 'mem-session-' + index;
        checkbox.checked = state.selected.has(session.id);
        checkbox.disabled = state.busy;
        sessionCheckboxes.set(session.id, checkbox);
        checkbox.addEventListener('change', function () {
          if (checkbox.checked) state.selected.add(session.id);
          else state.selected.delete(session.id);
          syncBulkSelection();
          syncApply();
          announceSelection({ type: 'session', selected: checkbox.checked, title: session.title || tr('未命名会话', 'Untitled conversation') });
        });
        row.appendChild(checkbox);
        var main = node('div', 'mem-session-main');
        var title = node('label', 'mem-session-title', session.title || tr('未命名会话', 'Untitled conversation'));
        title.setAttribute('for', checkbox.id);
        main.appendChild(title);
        var meta = [];
        meta.push(formatWhen(session.updatedAt));
        meta.push(Number.isFinite(session.messageCount) ? tr(session.messageCount + ' 条消息', englishCount(session.messageCount, 'message', 'messages'))
          : tr('预览后统计', 'Count on preview'));
        if (session.model) meta.push(session.model);
        main.appendChild(node('span', 'mem-session-meta', meta.join(' · ')));
        row.appendChild(main);
        var preview = node('button', 'mem-session-preview');
        preview.type = 'button';
        preview.disabled = state.busy;
        preview.setAttribute('aria-controls', els.preview.id);
        previewButtons.set(session.id, preview);
        preview.addEventListener('click', function () { togglePreview(session); });
        row.appendChild(preview);
        els.list.appendChild(row);
      });
      syncPreviewButtons();
      syncBulkSelection();
    }

    function syncPreviewButtons() {
      previewButtons.forEach(function (button, id) {
        var expanded = state.previewId === id;
        button.textContent = expanded ? tr('收起', 'Hide') : tr('预览', 'Preview');
        button.setAttribute('aria-expanded', String(expanded));
      });
    }

    function closePreview(returnFocus) {
      var button = previewButtons.get(state.previewId);
      state.previewRequest++;
      state.previewId = '';
      els.preview.hidden = true;
      els.preview.replaceChildren();
      els.browse.dataset.preview = 'false';
      syncPreviewButtons();
      if (returnFocus && button && !button.disabled) button.focus();
    }

    async function togglePreview(session) {
      if (state.busy) return;
      if (state.previewId === session.id) {
        closePreview(false);
        return;
      }
      var request = ++state.previewRequest;
      state.previewId = session.id;
      els.preview.hidden = false;
      els.browse.dataset.preview = 'true';
      syncPreviewButtons();

      var head = node('div', 'mem-preview-head');
      var title = node('strong', '', session.title || tr('未命名会话', 'Untitled conversation'));
      var facts = node('span', 'mem-preview-facts');
      var close = node('button', 'mem-preview-close', '×');
      close.type = 'button';
      close.setAttribute('aria-label', tr('关闭预览', 'Close preview'));
      close.addEventListener('click', function () { closePreview(true); });
      head.append(title, facts, close);

      var content = node('div', 'mem-preview-content');
      var loading = node('p', 'mem-preview-loading', tr('正在读取预览…', 'Reading preview…'));
      loading.setAttribute('role', 'status');
      content.append(loading);
      els.preview.replaceChildren(head, content);
      try {
        var result = await bridge.memoryMigrationPreview({ sourceId: state.sourceId, sessionId: session.id });
        if (request !== state.previewRequest) return;
        if (!result || result.ok !== true) {
          showError(result && result.message);
          return;
        }
        title.textContent = result.session.title || title.textContent;
        var details = [tr('前 ' + result.messages.length + ' 条 / 共 ' + result.total + ' 条', 'First ' + result.messages.length + ' of ' + result.total)];
        if (result.coverage && result.coverage.status === 'partial') details.push(tr('部分内容已截断', 'partially truncated'));
        if (result.redactions) details.push(tr('已脱敏 ' + result.redactions + ' 处', result.redactions + ' redacted'));
        facts.textContent = details.join(' · ');
        content.replaceChildren();
        result.messages.forEach(function (message) {
          var row = node('div', 'mem-preview-message');
          row.dataset.role = message.role;
          row.appendChild(node('span', 'mem-preview-role', message.role === 'user' ? tr('用户', 'User') : tr('助手', 'Assistant')));
          var previewText = node('div', 'mem-preview-text');
          if (message.role !== 'user' && window.OpenBotMarkdown && typeof window.OpenBotMarkdown.render === 'function'){
            previewText.className += ' uw-thread-markdown';
            previewText.appendChild(window.OpenBotMarkdown.render(String(message.text == null ? '' : message.text), { links:true }));
          } else {
            previewText.textContent = String(message.text == null ? '' : message.text);
          }
          row.appendChild(previewText);
          content.appendChild(row);
        });
        if (result.total > result.messages.length) content.appendChild(node('p', 'mem-preview-more', tr('仅显示开头部分，导入时会按上限保留完整文本。', 'Only the beginning is shown; the import keeps full text up to the limit.')));
      } catch (_) {
        showError();
      }
      function showError(message) {
        if (request !== state.previewRequest) return;
        var failure = node('p', 'mem-preview-error', message || tr('预览失败。', 'Preview failed.'));
        failure.setAttribute('role', 'alert');
        var retry = node('button', 'mem-preview-retry', tr('重试', 'Retry'));
        retry.type = 'button';
        retry.addEventListener('click', function () {
          if (state.busy) return;
          state.previewId = '';
          togglePreview(session);
        });
        content.replaceChildren(failure, retry);
      }
    }

    function clearSessions() {
      closePreview(false);
      state.sessions = [];
      state.selected.clear();
      renderSessions();
    }

    function loadSessions() {
      var sourceId = els.source.value;
      if (state.busy || !sourceId) return Promise.resolve();
      state.sourceId = sourceId;
      clearSessions();
      setBusy(true);
      setStatus(tr('正在读取会话列表…', 'Reading conversations…'));
      return bridge.memoryMigrationSessions({ sourceId: sourceId }).then(function (result) {
        if (!result || result.ok !== true) {
          state.sessions = [];
          renderSessions();
          setStatus((result && result.message) || tr('无法读取会话。', 'Could not read conversations.'), 'error');
          return;
        }
        state.sessions = Array.isArray(result.sessions) ? result.sessions : [];
        renderSessions();
        var warnings = Array.isArray(result.warnings) ? result.warnings : [];
        if (!state.sessions.length) setStatus(tr('这个来源没有可导入的会话。', 'No importable conversations in this source.'));
        else {
          var amount = englishCount(state.sessions.length, 'conversation', 'conversations');
          if (warnings.length) setStatus(tr('已读取 ' + state.sessions.length + ' 个会话（部分内容可能无法读取）。', 'Loaded ' + amount + ' (some content may be unreadable).'), 'warning');
          else setStatus(tr('已读取 ' + state.sessions.length + ' 个会话。', 'Loaded ' + amount + '.'), 'ok', true);
        }
      }).catch(function () {
        state.sessions = [];
        renderSessions();
        setStatus(tr('无法读取会话。', 'Could not read conversations.'), 'error');
      }).then(function () { setBusy(false); });
    }

    function targetBots() {
      return typeof options.getBots === 'function' ? options.getBots() || [] : [];
    }

    function fillTargets() {
      var current = els.existing.value;
      els.existing.replaceChildren(new Option(tr('选择目标 Bot', 'Choose target Bot'), ''));
      targetBots().slice().sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); }).forEach(function (bot) {
        els.existing.add(new Option(bot.name, bot.id));
      });
      if (Array.from(els.existing.options).some(function (option) { return option.value === current; })) els.existing.value = current;
      syncTargetIdentity();
    }

    function showIndex(index) {
      if (!index || !index.available) return;
      var sessions = Number.isSafeInteger(index.sessionCount) ? index.sessionCount : 0;
      var agents = Number.isSafeInteger(index.agentCount) ? index.agentCount : 0;
      var added = Number.isSafeInteger(index.addedSources) ? index.addedSources : 0;
      var facts = [
        tr('来自 Magpie', 'From Magpie'),
        tr(agents + ' 个智能体', englishCount(agents, 'agent', 'agents')),
        tr(sessions + ' 个会话', englishCount(sessions, 'conversation', 'conversations'))
      ];
      if (added > 0) facts.push(tr('新增 ' + added + ' 个来源', englishCount(added, 'extra source', 'extra sources')));
      els.magpie.textContent = facts.join(' · ');
      els.magpie.hidden = false;
    }

    async function scan() {
      if (state.busy) return;
      setBusy(true);
      // Drop the previous selection before asking the host. A failed rescan
      // must never leave an import action pointing to an obsolete source.
      clearSessions();
      setPhase('scanning');
      setStatus(tr('正在查找本机会话…', 'Looking for local conversations…'));
      var result;
      try {
        result = await bridge.memoryMigrationSources();
      } catch (_) {
        result = null;
      }
      if (!result || result.ok !== true) {
        setPhase('error');
        setStatus((result && result.message) || tr('扫描失败，请重试。', 'Could not scan. Please try again.'), 'error');
        setBusy(false);
        return;
      }
      state.sources = Array.isArray(result.sources) ? result.sources : [];
      state.providers = Array.isArray(result.providers) ? result.providers : [];
      fillProviders(result.activeProfileId || '');
      fillSources();
      fillTargets();
      if (!state.sourceId) {
        setPhase('empty');
        setStatus(tr('没有可读取的本机会话来源。', 'No readable conversation sources were found.'));
        setBusy(false);
        return;
      }
      setPhase('ready');
      showIndex(result.magpie);
      setBusy(false);
      setStatus('');
      return loadSessions();
    }

    function apply() {
      if (state.busy || !state.selected.size) return;
      if (state.selected.size > 20) {
        setStatus(tr('一次最多导入 20 个会话，请减少选择。', 'Import up to 20 conversations at a time.'), 'error');
        return;
      }
      var mode = els.mode.value;
      var botId = els.existing.value;
      var targetBot = mode === 'existing' && targetBots().find(function (bot) { return bot.id === botId; });
      if (mode === 'existing' && !targetBot) {
        fillTargets();
        setStatus(tr('请选择要并入的 Bot。', 'Choose a target Bot.'), 'error');
        syncApply();
        return;
      }
      var count = state.selected.size;
      var amount = englishCount(count, 'conversation', 'conversations');
      var prompt = mode === 'new'
        ? tr('将把 ' + count + ' 个会话分别导入为新的 Bot。来源不会修改，重复内容会自动跳过。继续？',
          'Import ' + amount + ' as ' + (count === 1 ? 'a new Bot' : 'new Bots') + '? Sources stay unchanged and duplicates are skipped.')
        : tr('将把 ' + count + ' 个会话并入“' + (targetBot ? targetBot.name : '') + '”。重复内容会自动跳过。继续？',
          'Merge ' + amount + ' into "' + (targetBot ? targetBot.name : '') + '"? Duplicates are skipped.');
      if (typeof root.confirm === 'function' && !root.confirm(prompt)) return;
      setBusy(true);
      setStatus(tr('正在导入…', 'Importing…'));
      bridge.memoryMigrationApply({
        sourceId: state.sourceId,
        sessionIds: Array.from(state.selected),
        providerId: state.providerId,
        model: state.model,
        target: { mode: mode, botId: mode === 'existing' ? botId : undefined }
      }).then(function (result) {
        if (!result || result.ok !== true) {
          setStatus((result && result.message) || tr('导入失败。', 'Import failed.'), 'error');
          return;
        }
        var parts = [];
        if (result.created && result.created.length) {
          parts.push(tr('新建 ' + result.created.length + ' 个 Bot：' + result.created.map(function (row) { return row.name; }).join('、'),
            'Created ' + englishCount(result.created.length, 'Bot', 'Bots') + ': ' + result.created.map(function (row) { return row.name; }).join(', ')));
        }
        if (result.merged) {
          parts.push(tr('并入“' + result.merged.botName + '”：新增 ' + result.merged.added + ' 条，跳过重复 ' + result.merged.skipped + ' 条',
            'Merged into "' + result.merged.botName + '": ' + result.merged.added + ' added, ' + result.merged.skipped + ' duplicates skipped'));
        }
        if (result.reused && result.reused.length) {
          var reusedAdded = result.reused.reduce(function (sum, row) { return sum + row.messages; }, 0);
          var reusedSkipped = result.reused.reduce(function (sum, row) { return sum + row.skipped; }, 0);
          parts.push(tr('已存在 ' + result.reused.length + ' 个 Bot：新增 ' + reusedAdded + ' 条，跳过重复 ' + reusedSkipped + ' 条',
            'Matched ' + englishCount(result.reused.length, 'existing Bot', 'existing Bots') + ': ' + reusedAdded + ' added, ' + englishCount(reusedSkipped, 'duplicate', 'duplicates') + ' skipped'));
        }
        if (result.redactions) parts.push(tr('已脱敏 ' + result.redactions + ' 处', result.redactions + ' secrets redacted'));
        setStatus(parts.join('；'), 'ok');
        state.selected.clear();
        closePreview(false);
        renderSessions();
        fillTargets();
        syncApply();
      }).catch(function () {
        setStatus(mode === 'existing'
          ? tr('未能确认导入结果。请检查目标 Bot 后再重试。', 'Could not confirm the import result. Check the target Bot before retrying.')
          : tr('未能确认导入结果。请检查 Bot 列表后再重试。', 'Could not confirm the import result. Check the Bot list before retrying.'), 'error');
      }).then(function () { setBusy(false); });
    }

    els.scan.addEventListener('click', scan);
    els.source.addEventListener('change', function () { setNote(); loadSessions(); });
    els.provider.addEventListener('change', syncProvider);
    els.mode.addEventListener('change', function () {
      if (els.mode.value === 'existing') fillTargets();
      syncApply();
    });
    els.existing.addEventListener('change', function () { syncTargetIdentity(); syncApply(); });
    els.apply.addEventListener('click', apply);
    setPhase('idle');
    setBusy(false);

    return { scan: scan, reload: loadSessions };
  }

  root.OpenBotMemoryMigration = { create: create };
})(window);
