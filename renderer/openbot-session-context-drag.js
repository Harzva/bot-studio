(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.OpenBotSessionContextDrag = api;
})(typeof window === 'object' ? window : globalThis, function (root) {
  'use strict';

  var MIME_TYPE = 'application/x-openbot-session-context';
  var DEFAULT_MAX_CHARS = 6000;
  var MAX_TURN_CHARS = 1200;
  var MAX_RECENT_TURNS = 8;
  var MAX_CHIP_LABEL_CHARS = 48;
  var STYLE_ID = 'openbot-session-context-drag-styles';
  var BAR_ID = 'composer-session-context-bar';
  var HINT_ID = 'ob-session-drop-hint';

  var SOURCE_LABELS = {
    codex: 'Codex',
    'codex-cli': 'Codex',
    openai: 'OpenAI',
    kimi: 'Kimi',
    'kimi-code': 'Kimi',
    'kimi-cli': 'Kimi',
    claude: 'Claude Code',
    'claude-code': 'Claude Code',
    gemini: 'Gemini',
    'gemini-cli': 'Gemini',
    opencode: 'OpenCode',
    codebuddy: 'CodeBuddy',
    workbuddy: 'WorkBuddy',
    hermes: 'Hermes',
    openclaw: 'OpenClaw',
    zcode: 'ZCode',
    dsh: 'DeepSeek Harness',
    agy: 'Antigravity',
    'cursor-agent': 'Cursor Agent',
    'grok-bot': 'Grok Bot',
    grok: 'Grok',
    qwen: 'Qwen',
    pi: 'Pi',
    muse: 'Muse Code',
    goose: 'Goose',
    copilot: 'Copilot',
    amp: 'Amp',
    aider: 'Aider',
    cline: 'Cline',
    openbot: 'OpenBot',
    local: 'OpenBot'
  };

  var SOURCE_ICONS = {
    openbot: 'assets/openbot-icon.svg',
    local: 'assets/openbot-icon.svg'
  };

  function brandAssetPath(value) {
    var brand = root && root.OpenBotAgentBrand;
    if (!brand || typeof brand.assetPaths !== 'function') return '';
    var paths = brand.assetPaths(value);
    return paths && paths.brand !== 'generic' ? String(paths.light || '') : '';
  }

  function sanitizeAssetIcon(raw) {
    var val = String(raw || '').trim().replace(/^\/+/, '');
    if (!val || val.indexOf('..') >= 0 || /^[a-z]+:/i.test(val)) return '';
    if (val.indexOf('assets/') === 0) return val;
    if (/^(?:agent-logos|app-logos|bot-studio|brand-logos)\/[A-Za-z0-9._-]+$/.test(val)) {
      return 'assets/' + val;
    }
    return '';
  }

  function resolveSourceIcon(meta, element) {
    meta = meta || {};
    var direct = sanitizeAssetIcon(meta.sourceIcon);
    if (direct) return direct;
    var typeKey = String(meta.sourceType || meta.source || meta.provider || meta.harness || '').trim().toLowerCase().replace(/^agent:/, '');
    if (typeKey && SOURCE_ICONS[typeKey]) return SOURCE_ICONS[typeKey];
    var knownTypeIcon = brandAssetPath(typeKey);
    if (knownTypeIcon) return knownTypeIcon;
    var sid = String(meta.sourceId || '').trim().toLowerCase();
    if (sid) {
      var prefix = sid.split(/[:/._-]/)[0];
      if (SOURCE_ICONS[sid]) return SOURCE_ICONS[sid];
      if (SOURCE_ICONS[prefix]) return SOURCE_ICONS[prefix];
      var knownIdIcon = brandAssetPath(sid) || brandAssetPath(prefix);
      if (knownIdIcon) return knownIdIcon;
    }
    var labelKey = String(meta.sourceLabel || '').trim().toLowerCase();
    if (labelKey) {
      var labelBrand = labelKey.indexOf('kimi') >= 0 ? 'kimi'
        : labelKey.indexOf('codex') >= 0 ? 'codex'
          : labelKey.indexOf('claude') >= 0 ? 'claude'
            : labelKey.indexOf('codebuddy') >= 0 ? 'codebuddy'
              : labelKey.indexOf('grok') >= 0 ? 'grok'
                : labelKey.indexOf('gemini') >= 0 ? 'gemini'
                  : labelKey.indexOf('opencode') >= 0 ? 'opencode' : '';
      var knownLabelIcon = brandAssetPath(labelBrand);
      if (knownLabelIcon) return knownLabelIcon;
    }
    if (element && element.querySelector) {
      var img = element.querySelector('.ouw-association-avatar img, img.bot-associations-origin-icon');
      var domSrc = img && img.getAttribute ? sanitizeAssetIcon(img.getAttribute('src')) : '';
      if (domSrc) return domSrc;
    }
    if (typeKey || sid || labelKey) return 'assets/agent-logos/generic.svg';
    return '';
  }

  function tr(zh, en) {
    var i18n = root && root.OpenBotI18n;
    return i18n && typeof i18n.t === 'function' ? i18n.t(zh, en) : zh;
  }

  function cleanTitle(raw) {
    var text = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    return text
      .replace(/^(?:【仅索引】|\[仅索引\]|\[Index only\]|【Index only】)\s*/i, '')
      .trim();
  }

  function normalizeSourceLabel(sourceType, rawLabel, sourceId) {
    var direct = String(rawLabel || '').replace(/\s+/g, ' ').trim();
    if (direct) {
      direct = direct.replace(/\s*[·•]\s*(?:仅索引|Index only)\s*$/i, '').trim();
    }
    var typeKey = String(sourceType || '').trim().toLowerCase();
    if (typeKey && SOURCE_LABELS[typeKey]) {
      return direct && direct.toLowerCase() !== typeKey ? direct : SOURCE_LABELS[typeKey];
    }
    if (direct) return direct;
    var sid = String(sourceId || '').trim().toLowerCase();
    if (sid) {
      var prefix = sid.split(/[:/._-]/)[0];
      if (SOURCE_LABELS[sid]) return SOURCE_LABELS[sid];
      if (SOURCE_LABELS[prefix]) return SOURCE_LABELS[prefix];
    }
    return '';
  }

  function stripDuplicateSourcePrefix(title, sourceLabel) {
    if (!title || !sourceLabel) return title;
    var escaped = sourceLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var re = new RegExp('^' + escaped + '\\s*[:：\\-·]\\s*', 'i');
    return title.replace(re, '').trim() || title;
  }

  function truncateInline(text, maxLen) {
    var s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!maxLen || s.length <= maxLen) return s;
    return s.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
  }

  function formatChipLabel(meta, translateFn) {
    var t = typeof translateFn === 'function' ? translateFn : tr;
    var sourceLabel = normalizeSourceLabel(meta && meta.sourceType, meta && meta.sourceLabel, meta && meta.sourceId);
    var rawTitle = cleanTitle(meta && meta.title) || String((meta && (meta.sessionId || meta.nativeSessionId || meta.threadId || meta.id)) || '').trim() || t('未命名会话', 'Untitled session');
    var title = sourceLabel ? stripDuplicateSourcePrefix(rawTitle, sourceLabel) : rawTitle;
    var body = sourceLabel ? (sourceLabel + ' · ' + title) : title;
    return truncateInline(body, MAX_CHIP_LABEL_CHARS);
  }

  function formatChipTooltip(meta, translateFn) {
    var t = typeof translateFn === 'function' ? translateFn : tr;
    meta = meta || {};
    var sourceLabel = normalizeSourceLabel(meta.sourceType, meta.sourceLabel, meta.sourceId);
    var fullTitle = cleanTitle(meta.title) || meta.sessionId || meta.threadId || t('未命名会话', 'Untitled session');
    var sessionId = String(meta.nativeSessionId || meta.sessionId || meta.threadId || '').trim();
    var cwd = String(meta.cwd || '').trim();
    return [
      sourceLabel,
      fullTitle,
      sessionId ? (t('会话 ID', 'Session ID') + ': ' + sessionId) : '',
      cwd ? (t('目录', 'Dir') + ': ' + cwd) : ''
    ].filter(Boolean).join(' · ').slice(0, 400);
  }

  function extractRefId(rawRef) {
    var s = String(rawRef || '').trim();
    if (!s) return '';
    var idx = s.indexOf(':');
    return idx >= 0 ? s.slice(idx + 1).trim() : s;
  }

  function normalizeMessages(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    for (var i = 0; i < raw.length; i += 1) {
      var msg = raw[i];
      if (!msg || typeof msg !== 'object') continue;
      var roleRaw = String(msg.role || msg.speaker || msg.kind || '').toLowerCase();
      var role = (roleRaw === 'user' || roleRaw === 'human')
        ? 'user'
        : ((roleRaw === 'assistant' || roleRaw === 'bot' || roleRaw === 'model' || roleRaw === 'agent') ? 'assistant' : '');
      if (!role) continue;
      var text = String(msg.text || msg.content || msg.body || '').trim();
      if (!text) continue;
      out.push({ role: role, text: text, ts: msg.ts || msg.createdAt || null });
    }
    return out;
  }

  function parseJsonSafe(raw) {
    if (!raw || typeof raw !== 'string') return null;
    try {
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function parseSessionPayload(input, element) {
    var data = null;
    if (typeof input === 'string') {
      data = parseJsonSafe(input);
    } else if (input && typeof input === 'object') {
      if (typeof input.getAttribute === 'function' && !element) {
        element = input;
      } else {
        data = input.session || input.payload || input;
      }
    }
    if (element && typeof element.getAttribute === 'function') {
      var attrJson = element.getAttribute('data-session-drag-payload') || (element.dataset && element.dataset.sessionDragPayload);
      var parsedAttr = parseJsonSafe(attrJson);
      if (parsedAttr) {
        data = Object.assign({}, parsedAttr, data && typeof data === 'object' ? data : {});
      }
    }
    var obj = data && typeof data === 'object' ? data : {};
    var domThreadId = element && typeof element.getAttribute === 'function'
      ? (element.getAttribute('data-bot-related-thread') || extractRefId(element.getAttribute('data-bot-related-ref')))
      : '';
    var domTitleEl = element && element.querySelector
      ? (element.querySelector('.bot-associations-origin-title, .ouw-association-name') || null)
      : null;
    var domMetaEl = element && element.querySelector
      ? (element.querySelector('.bot-associations-origin-name, .ouw-association-meta') || null)
      : null;
    var domWorktreeEl = element && element.querySelector
      ? element.querySelector('[data-ouw-session-worktree]')
      : null;

    var threadId = String(obj.threadId || obj.id || domThreadId || '').trim();
    var nativeSessionId = String(obj.nativeSessionId || obj.sourceSessionId || obj.nativeId || (element && element.getAttribute && element.getAttribute('data-native-session-id')) || '').trim();
    var sessionId = String(obj.sessionId || nativeSessionId || threadId || (element && element.getAttribute && element.getAttribute('data-session-id')) || '').trim();
    var id = String(obj.id || threadId || sessionId || nativeSessionId || '').trim();
    var sourceId = String(obj.sourceId || (element && element.getAttribute && element.getAttribute('data-session-source-id')) || '').trim();
    var sourceType = String(obj.sourceType || obj.source || obj.provider || obj.harness || (element && element.getAttribute && element.getAttribute('data-session-source-type')) || '').trim();
    var rawMetaText = domMetaEl ? String(domMetaEl.textContent || '').trim() : '';
    var rawSourceLabel = obj.sourceLabel || obj.originLabel || obj.sourceName || (element && element.getAttribute && element.getAttribute('data-session-source-label')) || (rawMetaText ? rawMetaText.split(/\s*[·•]\s*/)[0] : '');
    var sourceLabel = normalizeSourceLabel(sourceType, rawSourceLabel, sourceId);
    var title = cleanTitle(
      obj.title || obj.label || obj.name ||
      (element && element.getAttribute && element.getAttribute('data-session-title')) ||
      (domTitleEl ? domTitleEl.textContent : '')
    );
    var cwd = String(
      obj.cwd || obj.workdir || obj.projectPath || obj.canonicalPath ||
      (element && element.getAttribute && element.getAttribute('data-session-cwd')) ||
      (domWorktreeEl && domWorktreeEl.getAttribute('title')) || ''
    ).trim();
    var projectName = String(obj.projectName || obj.projectTitle || (element && element.getAttribute && element.getAttribute('data-session-project')) || '').trim();
    var targetBotId = String(obj.targetBotId || obj.botId || '').trim();
    var originBotId = String(obj.originBotId || '').trim();
    var rawMessages = (Array.isArray(obj.messages) && obj.messages.length ? obj.messages : null)
      || (Array.isArray(obj.excerptMessages) && obj.excerptMessages.length ? obj.excerptMessages : null)
      || obj.turns || obj.excerpts || obj.recentMessages;
    var messages = normalizeMessages(rawMessages);
    var summary = String(obj.summary || obj.excerpt || obj.text || '').trim();
    var indexOnly = Boolean(obj.indexOnly || (element && element.getAttribute && element.getAttribute('data-session-index-only') === 'true'));
    var botAvatar = String(obj.botAvatar || obj.avatar || (element && element.getAttribute && element.getAttribute('data-session-bot-avatar')) || '').trim();
    var botColor = String(obj.botColor || obj.color || (element && element.getAttribute && element.getAttribute('data-session-bot-color')) || '').trim();
    var sourceIcon = resolveSourceIcon({
      sourceIcon: obj.sourceIcon || (element && element.getAttribute && element.getAttribute('data-session-source-icon')),
      sourceType: sourceType,
      sourceId: sourceId,
      sourceLabel: sourceLabel
    }, element);

    if (!id && !title) return null;
    return {
      id: id || title,
      threadId: threadId || '',
      sessionId: sessionId || id || '',
      nativeSessionId: nativeSessionId || '',
      sourceId: sourceId,
      sourceType: sourceType,
      sourceLabel: sourceLabel,
      sourceIcon: sourceIcon,
      botAvatar: botAvatar,
      botColor: botColor,
      title: title || sessionId || id,
      cwd: cwd,
      projectName: projectName,
      originBotId: originBotId,
      targetBotId: targetBotId,
      spaceId: obj.spaceId ? String(obj.spaceId) : '',
      scopeRevision: obj.scopeRevision !== undefined ? obj.scopeRevision : undefined,
      messages: messages,
      summary: summary,
      indexOnly: indexOnly
    };
  }

  function dedupKeyForSession(meta) {
    if (!meta) return '';
    var src = String(meta.sourceType || meta.sourceId || meta.sourceLabel || '').trim().toLowerCase();
    var sid = String(meta.nativeSessionId || meta.threadId || meta.sessionId || meta.id || meta.title || '').trim().toLowerCase();
    return 'session:' + src + '::' + sid;
  }

  function truncateTurn(text, limit) {
    var s = String(text || '').trim();
    if (!limit || s.length <= limit) return s;
    if (limit <= 16) return s.slice(0, limit);
    return s.slice(0, limit - 8).trimEnd() + '…（已截断）';
  }

  function buildSessionContextText(meta, historyResult, options) {
    options = options || {};
    var maxChars = Number.isFinite(Number(options.maxChars)) && Number(options.maxChars) > 200
      ? Math.floor(Number(options.maxChars))
      : DEFAULT_MAX_CHARS;
    var t = typeof options.tr === 'function' ? options.tr : tr;
    meta = meta || {};
    var title = cleanTitle(meta.title) || meta.sessionId || meta.threadId || t('未命名会话', 'Untitled session');
    var sourceLabel = normalizeSourceLabel(meta.sourceType, meta.sourceLabel, meta.sourceId);
    var sessionId = String(meta.nativeSessionId || meta.sessionId || meta.threadId || meta.id || '').trim();
    var threadId = String(meta.threadId || '').trim();
    var cwd = String(meta.cwd || '').trim();
    var projectName = String(meta.projectName || '').trim();

    var lines = ['## ' + t('引用会话上下文', 'Referenced session context') + '：' + title];
    if (sourceLabel) lines.push('- ' + t('来源', 'Source') + '：' + sourceLabel);
    if (sessionId) lines.push('- ' + t('会话 ID', 'Session ID') + '：' + sessionId);
    if (threadId && threadId !== sessionId) lines.push('- ' + t('工作区引用 ID', 'Workspace Thread ID') + '：' + threadId);
    if (cwd) lines.push('- ' + t('工作目录', 'Working directory') + '：' + cwd);
    if (projectName) lines.push('- ' + t('所属工程', 'Project') + '：' + projectName);

    var headerBlock = lines.join('\n');
    var rawMessages = (historyResult && (historyResult.messages || historyResult.items || historyResult.turns)) || meta.messages || [];
    var turns = normalizeMessages(rawMessages);

    var bodyBlock = '';
    if (turns.length) {
      var recent = turns.slice(-MAX_RECENT_TURNS);
      var sectionLead = '\n\n### ' + t('最近关键问答摘要', 'Recent Q&A summary') + '\n';
      var reserve = headerBlock.length + sectionLead.length + 24;
      var budget = Math.max(0, maxChars - reserve);
      var packed = [];
      // Pack newest turns backwards so the latest Q&A is always preserved within budget.
      var used = 0;
      for (var i = recent.length - 1; i >= 0; i -= 1) {
        var turn = recent[i];
        var roleName = turn.role === 'user' ? t('用户', 'User') : (sourceLabel || t('助手', 'Assistant'));
        var prefix = '**[' + roleName + ']** ';
        var remaining = budget - used - (packed.length ? 2 : 0) - prefix.length;
        if (remaining < 60) break;
        var cap = Math.min(MAX_TURN_CHARS, remaining);
        var formatted = prefix + truncateTurn(turn.text, cap);
        packed.unshift(formatted);
        used += formatted.length + (packed.length > 1 ? 2 : 0);
      }
      if (packed.length) {
        var truncatedOlder = packed.length < turns.length;
        bodyBlock = sectionLead + (truncatedOlder ? t('（已保留最近 ', '(Showing latest ') + packed.length + t(' 轮）\n', ' turns)\n') : '') + packed.join('\n\n');
      }
    }

    if (!bodyBlock) {
      var summaryText = String((historyResult && historyResult.summary) || meta.summary || '').trim();
      if (summaryText) {
        var sumLead = '\n\n### ' + t('会话摘要', 'Session summary') + '\n';
        var sumBudget = Math.max(80, maxChars - headerBlock.length - sumLead.length - 16);
        bodyBlock = sumLead + truncateTurn(summaryText, sumBudget);
      } else {
        bodyBlock = '\n\n' + t(
          '（当前仅获取到会话标题与元数据，暂无可读取的历史对话正文；请结合以上会话 ID 与工作目录继续参考或核查。）',
          '(Only session title and metadata are available right now without readable transcript text; use the session ID and working directory above as reference.)'
        );
      }
    }

    var full = headerBlock + bodyBlock;
    if (full.length > maxChars) {
      full = full.slice(0, Math.max(1, maxChars - 8)).trimEnd() + '\n…（已截断）';
    }
    return full;
  }

  function injectStyles(doc) {
    if (!doc || !doc.head || doc.getElementById(STYLE_ID)) return;
    var style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      'body[data-session-context-dragging="true"] #bot-list .bot-item,body[data-session-context-dragging="true"] #header-bot-switcher .header-bot-option,body[data-session-context-dragging="true"] .composer,body[data-session-context-dragging="true"] #chat-panel{transition:outline-color 120ms ease,background-color 120ms ease,box-shadow 120ms ease;}',
      '#bot-associations-panel [data-bot-related-thread][data-session-dragging="true"]{opacity:.55;}',
      '.composer[data-session-drop-over="chat"],#chat-panel[data-session-drop-over="chat"]{outline:2px dashed var(--accent,#0b66d6);outline-offset:-2px;background:color-mix(in srgb,var(--accent,#0b66d6) 5%,var(--bg-panel,#ffffff));}',
      '#bot-list .bot-item[data-session-drop-over="bot"],#header-bot-switcher .header-bot-option[data-session-drop-over="bot"]{outline:2px solid var(--accent,#0b66d6);outline-offset:-2px;background:var(--accent-soft,rgba(11,102,214,.09));border-radius:10px;}',
      '#' + HINT_ID + '{position:fixed;z-index:120;pointer-events:none;padding:5px 10px;border-radius:999px;border:1px solid color-mix(in srgb,var(--accent,#0b66d6) 35%,transparent);background:var(--bg-panel,#ffffff);color:var(--text,#1f2328);font-size:12px;font-weight:500;box-shadow:0 6px 20px rgba(15,23,42,.12);white-space:nowrap;}',
      '#' + HINT_ID + '[hidden]{display:none!important;}',
      'body .chat-input-bar .composer[data-has-session-ctx="true"]{grid-template-rows:auto auto auto;}',
      'body .chat-input-bar .composer #' + BAR_ID + '{grid-column:1 / -1;grid-row:1;display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;padding:2px 2px 4px;}',
      'body .chat-input-bar .composer #' + BAR_ID + '[hidden]{display:none!important;}',
      'body .chat-input-bar .composer[data-has-session-ctx="true"] #chat-input{grid-row:2;}',
      'body .chat-input-bar .composer[data-has-session-ctx="true"] .composer-tools,body .chat-input-bar .composer[data-has-session-ctx="true"] .app-observation-button,body .chat-input-bar .composer[data-has-session-ctx="true"] .send-btn{grid-row:3;}',
      '#' + BAR_ID + ' .ob-session-ctx-chip{display:inline-flex;align-items:center;gap:5px;max-width:100%;min-height:24px;padding:2px 6px 2px 7px;border-radius:999px;border:1px solid var(--border-soft,rgba(15,23,42,.12));background:var(--bg-2,rgba(15,23,42,.035));color:var(--text,#1f2328);font-size:11.5px;line-height:1.3;}',
      '#' + BAR_ID + ' .composer-session-chip-logo,.composer-ctx-chip .composer-session-chip-logo{width:14px;height:14px;flex:0 0 14px;border-radius:3px;object-fit:contain;display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;}',
      '#' + BAR_ID + ' .composer-session-chip-identity{display:inline-flex;align-items:center;gap:2px;flex:0 0 auto;vertical-align:middle;} ',
      '#' + BAR_ID + ' .composer-session-chip-agent-mark{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:0 0 14px;overflow:hidden;}',
      '#' + BAR_ID + ' .composer-session-chip-agent-mark[data-brand="kimi"]{padding:1px;border-radius:3px;background:#0b2a4a;box-sizing:border-box;}',
      '#' + BAR_ID + ' .composer-session-chip-logo-picture,.composer-ctx-chip .composer-session-chip-logo-picture{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:0 0 14px;}',
      '#' + BAR_ID + ' .composer-session-chip-logo.is-bot-avatar svg,.composer-ctx-chip .composer-session-chip-logo.is-bot-avatar svg{width:14px;height:14px;display:block;border-radius:50%;}',
      '#' + BAR_ID + ' .ob-session-ctx-chip-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px;}',
      '#' + BAR_ID + ' .ob-session-ctx-chip-remove{appearance:none;border:0;background:transparent;width:18px;height:18px;padding:0;border-radius:50%;color:var(--text-3,#686c74);font-size:13px;line-height:1;cursor:pointer;display:inline-grid;place-items:center;flex:0 0 auto;}',
      '#' + BAR_ID + ' .ob-session-ctx-chip-remove:hover{background:var(--bg-hover,rgba(15,23,42,.08));color:var(--text,#1f2328);}',
      '#' + BAR_ID + ' .ob-session-ctx-chip-remove:focus-visible{outline:2px solid var(--accent,#0b66d6);outline-offset:1px;}',
      '@media (prefers-color-scheme:dark){:where(:root:not([data-theme="light"])) #' + HINT_ID + '{background:#242424;color:#ececf1;border-color:rgba(91,140,255,.45);} :where(:root:not([data-theme="light"])) #' + BAR_ID + ' .ob-session-ctx-chip{background:rgba(255,255,255,.06);border-color:rgba(255,255,255,.12);color:#ececf1;}}',
      ':where(:root[data-theme="dark"],body[data-theme="dark"],body.dark) #' + HINT_ID + '{background:#242424;color:#ececf1;border-color:rgba(91,140,255,.45);}',
      ':where(:root[data-theme="dark"],body[data-theme="dark"],body.dark) #' + BAR_ID + ' .ob-session-ctx-chip{background:rgba(255,255,255,.06);border-color:rgba(255,255,255,.12);color:#ececf1;}'
    ].join('\n');
    doc.head.appendChild(style);
  }

  function create(options) {
    options = options || {};
    var doc = options.document || (root && root.document) || null;
    var win = options.window || root;
    var bridge = options.bridge !== undefined ? options.bridge : (win && win.grokbot);
    var maxChars = Number.isFinite(Number(options.maxChars)) ? Number(options.maxChars) : DEFAULT_MAX_CHARS;
    var translate = typeof options.tr === 'function' ? options.tr : tr;
    var getActiveBot = typeof options.getActiveBot === 'function' ? options.getActiveBot : function () { return null; };
    var getBotById = typeof options.getBotById === 'function' ? options.getBotById : function () { return null; };
    var switchToBotChat = typeof options.switchToBotChat === 'function' ? options.switchToBotChat : function () { return true; };
    var upsertContext = typeof options.upsertContext === 'function' ? options.upsertContext : function () { return null; };
    var removeContext = typeof options.removeContext === 'function' ? options.removeContext : function () { return false; };
    var getScope = typeof options.getScope === 'function' ? options.getScope : function () { return { spaceId: 'personal', scopeRevision: 0 }; };
    var onToast = typeof options.toast === 'function' ? options.toast : function () {};
    var getViewState = typeof options.getViewState === 'function' ? options.getViewState : function () { return { view: 'chat', botMode: 'all' }; };
    var nowFn = typeof options.now === 'function' ? options.now : function () { return Date.now(); };

    var activeDrag = null;
    var dropHighlightNode = null;
    var hintEl = null;
    var listeners = [];
    var destroyed = false;

    function listen(target, type, handler, opts) {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, handler, opts);
      listeners.push(function () { target.removeEventListener(type, handler, opts); });
    }

    function ensureHint() {
      if (!doc || !doc.body) return null;
      if (!hintEl || !hintEl.isConnected) {
        hintEl = doc.getElementById(HINT_ID);
        if (!hintEl) {
          hintEl = doc.createElement('div');
          hintEl.id = HINT_ID;
          hintEl.hidden = true;
          hintEl.setAttribute('aria-hidden', 'true');
          doc.body.appendChild(hintEl);
        }
      }
      return hintEl;
    }

    function setDropHighlight(node, kind, label, clientX, clientY) {
      if (dropHighlightNode && dropHighlightNode !== node) {
        dropHighlightNode.removeAttribute('data-session-drop-over');
      }
      dropHighlightNode = node || null;
      if (dropHighlightNode && kind) {
        dropHighlightNode.setAttribute('data-session-drop-over', kind);
      }
      var hint = ensureHint();
      if (!hint) return;
      if (!node || !label) {
        hint.hidden = true;
        hint.textContent = '';
        return;
      }
      hint.textContent = label;
      hint.hidden = false;
      if (typeof clientX === 'number' && typeof clientY === 'number') {
        var left = Math.min(Math.max(8, clientX + 14), Math.max(8, (win.innerWidth || 1024) - 240));
        var top = Math.min(Math.max(8, clientY + 18), Math.max(8, (win.innerHeight || 768) - 40));
        hint.style.left = Math.round(left) + 'px';
        hint.style.top = Math.round(top) + 'px';
      }
    }

    function clearDropHighlight() {
      setDropHighlight(null, '', '');
    }

    function finishDrag() {
      clearDropHighlight();
      if (activeDrag && activeDrag.sourceEl && typeof activeDrag.sourceEl.removeAttribute === 'function') {
        activeDrag.sourceEl.removeAttribute('data-session-dragging');
      }
      if (doc && doc.body && typeof doc.body.removeAttribute === 'function') {
        doc.body.removeAttribute('data-session-context-dragging');
      }
      activeDrag = null;
    }

    function focusChatInput() {
      if (!doc) return;
      var input = doc.getElementById('chat-input');
      if (input && typeof input.focus === 'function') {
        try { input.focus({ preventScroll: true }); } catch (_) { input.focus(); }
      }
    }

    function ensureInlineBar() {
      if (!doc) return null;
      var bar = doc.getElementById(BAR_ID);
      if (bar && bar.isConnected) return bar;
      var composer = doc.querySelector('.chat-input-bar .composer');
      if (!composer) return null;
      bar = doc.createElement('div');
      bar.id = BAR_ID;
      bar.className = 'ob-session-ctx-bar';
      bar.setAttribute('role', 'region');
      bar.setAttribute('aria-label', translate('已引用的会话上下文', 'Referenced session context'));
      bar.hidden = true;
      var chatInput = doc.getElementById('chat-input');
      if (chatInput && chatInput.parentNode === composer) composer.insertBefore(bar, chatInput);
      else composer.appendChild(bar);
      return bar;
    }

    function buildChipLogoNode(docRef, item, hostBot) {
      var sMeta = (item && item.sessionMeta) || item || {};
      var explicitIcon = sanitizeAssetIcon(item && (item.sourceIcon || sMeta.sourceIcon));
      var iconPath = resolveSourceIcon({
        sourceIcon: item && (item.sourceIcon || sMeta.sourceIcon),
        sourceType: item && (item.sourceType || sMeta.sourceType),
        sourceId: item && (item.sourceId || sMeta.sourceId),
        sourceLabel: item && (item.sourceLabel || sMeta.sourceLabel)
      });
      var botAvatar = String((item && item.botAvatar) || sMeta.botAvatar || (hostBot && hostBot.avatar) || '').trim();
      var botColor = String((item && item.botColor) || sMeta.botColor || (hostBot && hostBot.color) || '').trim();
      var hasBotIdentity = !!(botAvatar || botColor);

      function createBotAvatar() {
        var avatarWrap = docRef.createElement('span');
        avatarWrap.className = 'composer-session-chip-logo is-bot-avatar';
        avatarWrap.setAttribute('aria-hidden', 'true');
        if (root && root.OpenBotAvatars && typeof root.OpenBotAvatars.markup === 'function') {
          avatarWrap.innerHTML = root.OpenBotAvatars.markup(botAvatar, botColor, { size: 'mini' }) || '';
        } else {
          var fallbackDot = docRef.createElement('span');
          fallbackDot.style.width = '10px';
          fallbackDot.style.height = '10px';
          fallbackDot.style.borderRadius = '50%';
          fallbackDot.style.display = 'inline-block';
          fallbackDot.style.background = botColor || 'var(--accent, #0b66d6)';
          avatarWrap.appendChild(fallbackDot);
        }
        return avatarWrap;
      }

      function createAgentLogo() {
        var finalSrc = iconPath || 'assets/agent-logos/generic.svg';
        var mark = docRef.createElement('span');
        mark.className = 'composer-session-chip-agent-mark';
        mark.setAttribute('aria-hidden', 'true');
        var brandApi = root && root.OpenBotAgentBrand;
        if (brandApi && typeof brandApi.brandId === 'function') {
          mark.dataset.brand = brandApi.brandId((item && (item.sourceType || sMeta.sourceType)) || (item && item.sourceId) || sMeta.sourceId || 'generic');
        }
        var img = docRef.createElement('img');
        img.className = 'composer-session-chip-logo';
        img.alt = '';
        img.setAttribute('aria-hidden', 'true');
        img.width = 14;
        img.height = 14;
        img.src = finalSrc;
        if (/-light\.png$/i.test(finalSrc)) {
          var pic = docRef.createElement('picture');
          pic.className = 'composer-session-chip-logo-picture';
          pic.setAttribute('aria-hidden', 'true');
          var darkSrc = docRef.createElement('source');
          darkSrc.media = '(prefers-color-scheme: dark)';
          darkSrc.srcset = finalSrc.replace(/-light\.png$/i, '-dark.png');
          pic.appendChild(darkSrc);
          pic.appendChild(img);
          mark.appendChild(pic);
        } else mark.appendChild(img);
        return mark;
      }

      if (hasBotIdentity && iconPath) {
        var identityPair = docRef.createElement('span');
        identityPair.className = 'composer-session-chip-identity';
        identityPair.setAttribute('aria-hidden', 'true');
        identityPair.appendChild(createBotAvatar());
        identityPair.appendChild(createAgentLogo());
        return identityPair;
      }
      if (hasBotIdentity) return createBotAvatar();
      if (!iconPath) iconPath = explicitIcon;
      if (!iconPath) return createAgentLogo();
      var finalSrc = iconPath;
      var img = docRef.createElement('img');
      img.className = 'composer-session-chip-logo';
      img.alt = '';
      img.setAttribute('aria-hidden', 'true');
      img.width = 14;
      img.height = 14;
      img.src = finalSrc;
      if (/-light\.png$/i.test(finalSrc)) {
        var pic = docRef.createElement('picture');
        pic.className = 'composer-session-chip-logo-picture';
        pic.setAttribute('aria-hidden', 'true');
        var darkSrc = docRef.createElement('source');
        darkSrc.media = '(prefers-color-scheme: dark)';
        darkSrc.srcset = finalSrc.replace(/-light\.png$/i, '-dark.png');
        pic.appendChild(darkSrc);
        pic.appendChild(img);
        return pic;
      }
      return img;
    }

    function renderInlineSessionChips(bot, overrideItems) {
      if (!doc) return;
      var bar = ensureInlineBar();
      if (!bar) return;
      var composer = bar.closest ? bar.closest('.composer') : doc.querySelector('.chat-input-bar .composer');
      var vs = getViewState() || {};
      var visibleMode = vs.view === 'chat' && vs.botMode !== 'space';
      var rawItems = Array.isArray(overrideItems)
        ? overrideItems
        : (bot && Array.isArray(bot.importedContexts) ? bot.importedContexts : []);
      var sessionItems = visibleMode
        ? rawItems.filter(function (item) {
            return item && item.kind === 'session' && String(item.text || '').trim();
          })
        : [];
      bar.replaceChildren();
      if (!sessionItems.length || !bot) {
        bar.hidden = true;
        if (composer && composer.removeAttribute) composer.removeAttribute('data-has-session-ctx');
        return;
      }
      bar.hidden = false;
      if (composer && composer.setAttribute) composer.setAttribute('data-has-session-ctx', 'true');
      sessionItems.forEach(function (item) {
        var chip = doc.createElement('span');
        chip.className = 'ob-session-ctx-chip';
        chip.dataset.sessionCtxId = String(item.id || '');
        if (item.dedupKey) chip.dataset.sessionDedupKey = String(item.dedupKey);
        var sMeta = item.sessionMeta || {};
        chip.title = formatChipTooltip({
          sourceType: sMeta.sourceType,
          sourceId: sMeta.sourceId,
          sourceLabel: item.sourceLabel,
          title: item.title || item.chipLabel,
          sessionId: sMeta.nativeSessionId || sMeta.sessionId || sMeta.threadId,
          cwd: sMeta.cwd
        }, translate) || String(item.title || item.chipLabel || item.text || '').slice(0, 400);

        chip.appendChild(buildChipLogoNode(doc, item, bot));

        var labelSpan = doc.createElement('span');
        labelSpan.className = 'ob-session-ctx-chip-label';
        labelSpan.textContent = String(item.chipLabel || item.title || translate('会话上下文', 'Session'));
        chip.appendChild(labelSpan);

        var removeBtn = doc.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'ob-session-ctx-chip-remove';
        removeBtn.dataset.removeSessionCtxId = String(item.id || '');
        removeBtn.setAttribute('aria-label', translate('移除引用会话：', 'Remove referenced session: ') + labelSpan.textContent);
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', function (ev) {
          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
          removeContext(bot.id, item.id);
          renderInlineSessionChips(getBotById(bot.id) || bot);
        });
        chip.appendChild(removeBtn);
        bar.appendChild(chip);
      });
    }

    async function readSessionHistory(meta) {
      var enrichedMeta = Object.assign({}, meta);
      if (Array.isArray(meta.messages) && meta.messages.length) {
        return { meta: enrichedMeta, messages: meta.messages, available: true };
      }
      if (!bridge) {
        return { meta: enrichedMeta, messages: [], available: false };
      }
      var scope = (typeof getScope === 'function' ? getScope() : null) || { spaceId: 'personal', scopeRevision: 0 };
      var effectiveScope = {
        spaceId: meta.spaceId || scope.spaceId || 'personal',
        scopeRevision: meta.scopeRevision !== undefined ? meta.scopeRevision : (scope.scopeRevision !== undefined ? scope.scopeRevision : 0)
      };

      var collectedMessages = [];
      var summary = meta.summary || '';

      if (meta.threadId && typeof bridge.unifiedWorkspaceImportedHistory === 'function') {
        try {
          var histRes = await bridge.unifiedWorkspaceImportedHistory(Object.assign({}, effectiveScope, {
            threadId: String(meta.threadId)
          }));
          if (histRes && histRes.ok !== false && Array.isArray(histRes.items) && histRes.items.length) {
            collectedMessages = normalizeMessages(histRes.items);
          }
        } catch (_) {}
      }

      if (!collectedMessages.length && meta.sourceId && (meta.nativeSessionId || meta.threadId)) {
        var agentReader = typeof bridge.unifiedWorkspaceAgentHistory === 'function'
          ? bridge.unifiedWorkspaceAgentHistory
          : (typeof bridge.unifiedWorkspaceCodexHistory === 'function' ? bridge.unifiedWorkspaceCodexHistory : null);
        if (agentReader) {
          try {
            var agentRes = await agentReader(Object.assign({}, effectiveScope, {
              action: 'thread',
              sourceId: String(meta.sourceId),
              threadId: String(meta.nativeSessionId || meta.threadId),
              limit: 20
            }));
            if (agentRes && agentRes.ok !== false) {
              if (agentRes.thread) {
                if (!enrichedMeta.title && agentRes.thread.title) enrichedMeta.title = cleanTitle(agentRes.thread.title);
                if (!enrichedMeta.cwd && agentRes.thread.cwd) enrichedMeta.cwd = String(agentRes.thread.cwd);
              }
              if (Array.isArray(agentRes.items) && agentRes.items.length) {
                collectedMessages = normalizeMessages(agentRes.items);
              }
            }
          } catch (_) {}
        }
      }

      if (meta.threadId && typeof bridge.unifiedWorkspaceDetail === 'function') {
        try {
          var detailRes = await bridge.unifiedWorkspaceDetail(Object.assign({}, effectiveScope, {
            ref: { type: 'Thread', id: String(meta.threadId) }
          }));
          if (detailRes && detailRes.ok !== false) {
            var ent = detailRes.entity || {};
            if (!enrichedMeta.title && ent.title) enrichedMeta.title = cleanTitle(ent.title);
            if (!enrichedMeta.cwd) {
              var wt = Array.isArray(detailRes.worktrees) && detailRes.worktrees[0];
              enrichedMeta.cwd = String(ent.cwd || (wt && wt.canonicalPath) || '').trim();
            }
            if (!enrichedMeta.projectName && detailRes.project && detailRes.project.name) {
              enrichedMeta.projectName = String(detailRes.project.name);
            }
            if (!enrichedMeta.nativeSessionId && ent.nativeSessionId) {
              enrichedMeta.nativeSessionId = String(ent.nativeSessionId);
            }
            if (!collectedMessages.length) {
              collectedMessages = normalizeMessages(
                detailRes.messages || detailRes.recentMessages || detailRes.items || detailRes.importedExcerpts || ent.messages
              );
            }
            if (!summary && (detailRes.summary || ent.summary)) {
              summary = String(detailRes.summary || ent.summary).trim();
            }
          }
        } catch (_) {}
      }

      return {
        meta: enrichedMeta,
        messages: collectedMessages,
        summary: summary,
        available: collectedMessages.length > 0
      };
    }

    async function attachSessionToBot(targetBotId, rawMeta, attachOpts) {
      attachOpts = attachOpts || {};
      var meta = rawMeta && rawMeta.id ? rawMeta : parseSessionPayload(rawMeta);
      if (!meta) return { ok: false, reason: 'INVALID_SESSION_PAYLOAD' };

      var resolvedBotId = String(targetBotId || meta.targetBotId || '').trim();
      if (!resolvedBotId) {
        var active = getActiveBot();
        resolvedBotId = active ? String(active.id || '') : '';
      }
      var targetBot = resolvedBotId ? getBotById(resolvedBotId) : null;
      if (!targetBot) return { ok: false, reason: 'BOT_NOT_FOUND' };

      if (attachOpts.switchToBot !== false) {
        var switched = switchToBotChat(targetBot.id);
        if (switched === false) return { ok: false, reason: 'BOT_SWITCH_REJECTED' };
      }

      var dedupKey = dedupKeyForSession(meta);
      var initialChipLabel = formatChipLabel(meta, translate);
      var initialText = buildSessionContextText(meta, null, { maxChars: maxChars, tr: translate });
      var entry = {
        kind: 'session',
        dedupKey: dedupKey,
        chipLabel: initialChipLabel,
        title: meta.title || meta.sessionId || '',
        sourceLabel: meta.sourceLabel || '',
        sessionMeta: {
          threadId: meta.threadId,
          sessionId: meta.sessionId,
          nativeSessionId: meta.nativeSessionId,
          sourceId: meta.sourceId,
          sourceType: meta.sourceType,
          sourceIcon: meta.sourceIcon,
          botAvatar: meta.botAvatar,
          botColor: meta.botColor,
          cwd: meta.cwd,
          projectName: meta.projectName
        },
        text: initialText,
        addedAt: nowFn()
      };

      var savedEntry = upsertContext(targetBot.id, entry);
      if (!savedEntry) {
        if (attachOpts.silent !== true) onToast(translate('无法引用此会话，请重试。', 'Could not attach this session. Try again.'));
        return { ok: false, reason: 'CONTEXT_NOT_SAVED' };
      }
      var currentBot = getBotById(targetBot.id) || targetBot;
      var activeAfter = getActiveBot();
      if (activeAfter && String(activeAfter.id) === String(targetBot.id)) {
        renderInlineSessionChips(currentBot);
        if (attachOpts.focusInput !== false) {
          if (typeof options.beforeComposerFocus === 'function') options.beforeComposerFocus(targetBot.id);
          focusChatInput();
        }
      }
      if (attachOpts.silent !== true) {
        var isSwitched = attachOpts.previousBotId && String(attachOpts.previousBotId) !== String(targetBot.id);
        onToast(isSwitched
          ? translate('已切换到「' + (targetBot.name || 'Bot') + '」并引用会话上下文', 'Switched to "' + (targetBot.name || 'Bot') + '" with session context')
          : translate('已引用会话到本次对话上下文', 'Attached session to conversation context'));
      }

      if ((!meta.messages || !meta.messages.length) && bridge && savedEntry && savedEntry.id) {
        try {
          var hist = await readSessionHistory(meta);
          if (!destroyed && hist && (hist.available || hist.summary || (hist.meta && (hist.meta.cwd !== meta.cwd || hist.meta.title !== meta.title)))) {
            var latestBot = getBotById(targetBot.id);
            var stillPresent = latestBot && Array.isArray(latestBot.importedContexts) &&
              latestBot.importedContexts.some(function (item) { return item && item.id === savedEntry.id; });
            if (stillPresent) {
              var mergedMeta = Object.assign({}, meta, hist.meta || {});
              var updatedEntry = Object.assign({}, savedEntry, {
                chipLabel: formatChipLabel(mergedMeta, translate),
                title: mergedMeta.title || mergedMeta.sessionId || '',
                sourceLabel: mergedMeta.sourceLabel || '',
                sessionMeta: {
                  threadId: mergedMeta.threadId,
                  sessionId: mergedMeta.sessionId,
                  nativeSessionId: mergedMeta.nativeSessionId,
                  sourceId: mergedMeta.sourceId,
                  sourceType: mergedMeta.sourceType,
                  sourceIcon: mergedMeta.sourceIcon,
                  botAvatar: mergedMeta.botAvatar,
                  botColor: mergedMeta.botColor,
                  cwd: mergedMeta.cwd,
                  projectName: mergedMeta.projectName
                },
                text: buildSessionContextText(mergedMeta, hist, { maxChars: maxChars, tr: translate })
              });
              upsertContext(targetBot.id, updatedEntry);
              var curActive = getActiveBot();
              if (curActive && String(curActive.id) === String(targetBot.id)) {
                renderInlineSessionChips(getBotById(targetBot.id) || latestBot);
              }
            }
          }
        } catch (_) {}
      }

      return { ok: true, botId: targetBot.id, entry: savedEntry };
    }

    function resolveDropTarget(eventTarget) {
      if (!eventTarget || typeof eventTarget.closest !== 'function') return null;
      var botNode = eventTarget.closest('#bot-list .bot-item[data-id], #header-bot-switcher .header-bot-option[data-bot-id]');
      if (botNode) {
        var botId = String(botNode.dataset && (botNode.dataset.id || botNode.dataset.botId) || '').trim();
        var bot = botId ? getBotById(botId) : null;
        if (bot) {
          return {
            kind: 'bot',
            node: botNode,
            botId: bot.id,
            label: translate('松手引用到「' + (bot.name || 'Bot') + '」', 'Drop to attach to "' + (bot.name || 'Bot') + '"')
          };
        }
      }
      var composerNode = eventTarget.closest('.composer');
      var chatPanelNode = eventTarget.closest('#chat-panel');
      var chatNode = composerNode || chatPanelNode;
      if (chatNode && !chatNode.hidden && !(chatPanelNode && chatPanelNode.hidden)) {
        var active = getActiveBot();
        if (active) {
          return {
            kind: 'chat',
            node: composerNode || chatPanelNode,
            botId: active.id,
            label: translate('松手引用到当前对话（不会自动发送）', 'Drop to attach to current chat (will not auto-send)')
          };
        }
      }
      return null;
    }

    function isSessionDragEvent(event) {
      if (activeDrag) return true;
      var types = event && event.dataTransfer && event.dataTransfer.types;
      if (!types) return false;
      if (typeof types.includes === 'function') return types.includes(MIME_TYPE);
      return Array.prototype.indexOf.call(types, MIME_TYPE) >= 0;
    }

    if (doc) {
      injectStyles(doc);

      listen(doc, 'dragstart', function (event) {
        var target = event && event.target && event.target.closest
          ? event.target.closest('#bot-associations-panel [data-bot-related-thread]')
          : null;
        if (!target) return;
        var meta = parseSessionPayload(target);
        if (!meta) return;
        activeDrag = { meta: meta, sourceEl: target };
        if (event.dataTransfer) {
          try { event.dataTransfer.effectAllowed = 'copy'; } catch (_) {}
          try { event.dataTransfer.setData(MIME_TYPE, JSON.stringify(meta)); } catch (_) {}
          try { event.dataTransfer.setData('text/plain', formatChipLabel(meta, translate)); } catch (_) {}
        }
        if (doc.body && doc.body.setAttribute) doc.body.setAttribute('data-session-context-dragging', 'true');
        if (target.setAttribute) target.setAttribute('data-session-dragging', 'true');
      });

      listen(doc, 'dragover', function (event) {
        if (!isSessionDragEvent(event)) return;
        var target = resolveDropTarget(event.target);
        if (!target) {
          clearDropHighlight();
          return;
        }
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (event.dataTransfer) {
          try { event.dataTransfer.dropEffect = 'copy'; } catch (_) {}
        }
        setDropHighlight(target.node, target.kind, target.label, event.clientX, event.clientY);
      });

      listen(doc, 'dragenter', function (event) {
        if (!isSessionDragEvent(event)) return;
        var target = resolveDropTarget(event.target);
        if (!target) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        setDropHighlight(target.node, target.kind, target.label, event.clientX, event.clientY);
      });

      listen(doc, 'dragleave', function (event) {
        if (!isSessionDragEvent(event)) return;
        if (!event.relatedTarget) {
          clearDropHighlight();
          return;
        }
        if (dropHighlightNode && !dropHighlightNode.contains(event.relatedTarget)) {
          clearDropHighlight();
        }
      });

      listen(doc, 'drop', function (event) {
        if (!isSessionDragEvent(event)) return;
        var target = resolveDropTarget(event.target);
        var rawTransfer = event.dataTransfer && typeof event.dataTransfer.getData === 'function'
          ? event.dataTransfer.getData(MIME_TYPE)
          : '';
        var dragMeta = parseSessionPayload(rawTransfer) || (activeDrag && activeDrag.meta) || null;
        finishDrag();
        if (!target || !dragMeta) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        var prevBot = getActiveBot();
        void attachSessionToBot(target.botId, dragMeta, {
          switchToBot: true,
          focusInput: true,
          previousBotId: prevBot && prevBot.id
        });
      });

      listen(doc, 'dragend', function () {
        finishDrag();
      });
    }

    if (win) {
      listen(win, 'openbot:attach-session-context', function (event) {
        var rawDetail = event && event.detail;
        var meta = parseSessionPayload(rawDetail);
        if (!meta) return;
        var prevBot = getActiveBot();
        var prevBotId = prevBot && prevBot.id ? String(prevBot.id) : '';
        var targetBotId = meta.targetBotId || prevBotId;
        var vs = getViewState() || {};
        var shouldSwitch = Boolean(
          (targetBotId && targetBotId !== prevBotId) ||
          vs.view !== 'chat' ||
          vs.botMode === 'space' ||
          (rawDetail && rawDetail.returnToBotChat === true)
        );
        void attachSessionToBot(targetBotId, meta, {
          switchToBot: shouldSwitch,
          focusInput: shouldSwitch || !doc || !doc.querySelector || !doc.querySelector('[data-openbot-unified-workspace-content]:not([hidden])'),
          previousBotId: prevBotId
        });
      });
    }

    return {
      attachSessionToBot: attachSessionToBot,
      readSessionHistory: readSessionHistory,
      syncFromRenderer: function (bot, overrideItems) {
        renderInlineSessionChips(bot, overrideItems);
      },
      destroy: function () {
        destroyed = true;
        finishDrag();
        listeners.forEach(function (off) { off(); });
        listeners = [];
        if (hintEl && hintEl.parentNode) hintEl.parentNode.removeChild(hintEl);
        hintEl = null;
      }
    };
  }

  return {
    MIME_TYPE: MIME_TYPE,
    DEFAULT_MAX_CHARS: DEFAULT_MAX_CHARS,
    cleanTitle: cleanTitle,
    normalizeSourceLabel: normalizeSourceLabel,
    resolveSourceIcon: resolveSourceIcon,
    formatChipLabel: formatChipLabel,
    formatChipTooltip: formatChipTooltip,
    parseSessionPayload: parseSessionPayload,
    dedupKeyForSession: dedupKeyForSession,
    buildSessionContextText: buildSessionContextText,
    create: create
  };
});
