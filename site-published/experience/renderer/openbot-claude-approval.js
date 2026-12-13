(function (root) {
  'use strict';

  function element(tag, className, value) {
    var node = root.document.createElement(tag);
    if (className) node.className = className;
    if (value != null) node.textContent = value;
    return node;
  }

  function translator(options) {
    return typeof options?.tr === 'function' ? options.tr : function (zh) { return zh; };
  }

  function readBot(options, id) {
    if (id == null || typeof options?.readBot !== 'function') return null;
    try {
      var bot = options.readBot(id);
      return bot && String(bot.id) === String(id) ? bot : null;
    } catch (_) {
      return null;
    }
  }

  function displayName(value, bot, id, fallback) {
    var candidates = [value, bot && bot.name];
    for (var i = 0; i < candidates.length; i++) {
      var name = candidates[i];
      if (typeof name !== 'string' || !name.trim()) continue;
      if (id != null && name === String(id)) continue;
      return name;
    }
    return fallback;
  }

  function identity(id, name, options, fallback) {
    var bot = readBot(options, id);
    var label = displayName(name, bot, id, fallback);
    var brand = root.OpenBotAgentBrand;
    if (bot && brand && typeof brand.createBotAgentIdentity === 'function') {
      var snapshot = Object.assign({}, bot, { name: label });
      return brand.createBotAgentIdentity(root.document, {
        bot: snapshot,
        className: 'oca-bot-identity',
        showBotName: true,
        botSize: 'mini'
      });
    }
    return element('span', 'oca-bot-name', label);
  }

  function party(review, options, t, kind) {
    var row = element('div', 'oca-party');
    row.appendChild(element('span', 'oca-party-label', kind === 'from'
      ? t('发起方', 'From') : t('接收方', 'To')));
    var id = kind === 'from' ? review.fromId : review.botId;
    var name = kind === 'from' ? review.fromName : review.botName;
    var fallback = kind === 'from' ? t('发起 Bot', 'Sending Bot') : t('目标 Bot', 'Target Bot');
    row.appendChild(identity(id, name, options, fallback));
    return row;
  }

  function currentCodexParty(review, options, t) {
    var row = element('div', 'oca-party');
    var bot = readBot(options, review.fromId);
    row.appendChild(element('span', 'oca-party-label', t('本轮 Codex', 'This turn’s Codex')));
    row.appendChild(identity(review.fromId, bot && bot.name, options, t('当前 Bot', 'Current Bot')));
    return row;
  }

  function accessLine(t) {
    var line = element('div', 'oca-model-line oca-access-line');
    line.setAttribute('role', 'group');
    line.setAttribute('aria-label', t('本轮查询范围', 'Lookup for this turn'));
    var brand = root.OpenBotAgentBrand;
    function appendBrand(id, className, label) {
      var logo = brand && typeof brand.createLogo === 'function'
        ? brand.createLogo(root.document, id, { className: className, size: 16 }) : null;
      if (logo) line.appendChild(logo);
      else line.appendChild(element('span', 'oca-claude-wordmark', label));
      line.appendChild(element('span', 'oca-model-name', label));
    }
    appendBrand('codex', 'oca-codex-logo', 'Codex');
    var arrow = element('span', 'oca-party-arrow', '→');
    arrow.setAttribute('aria-hidden', 'true');
    line.appendChild(arrow);
    appendBrand('claude', 'oca-claude-logo', 'Claude');
    return line;
  }

  function modelDescription(modelId, t) {
    if (modelId !== 'native' && (typeof modelId !== 'string' || !modelId)) {
      return t('Claude 模型', 'Claude model');
    }
    var describe = root.OpenBotClaudeRepair && root.OpenBotClaudeRepair.describe;
    if (typeof describe !== 'function') {
      return modelId === 'native' ? t('原连接', 'Original connection') : t('Claude 模型', 'Claude model');
    }
    var described = '';
    try { described = describe.call(root.OpenBotClaudeRepair, modelId); } catch (_) {}
    if (typeof described !== 'string' || !described.trim()) {
      return modelId === 'native' ? t('原连接', 'Original connection') : t('Claude 模型', 'Claude model');
    }
    if (modelId === 'native') {
      return described.length <= 80 && !/[\/\\\r\n]/.test(described)
        ? described : t('原连接', 'Original connection');
    }
    // describe() is the only source of the visible model name. If it cannot
    // turn an input into a friendly Claude name, keep identifiers private.
    return /^Claude(?: [\p{L}\p{N}][\p{L}\p{N} .+_-]{0,58})?$/u.test(described)
      ? described : t('Claude 模型', 'Claude model');
  }

  function modelLine(review, t) {
    var line = element('div', 'oca-model-line');
    var brand = root.OpenBotAgentBrand;
    var logo = brand && typeof brand.createLogo === 'function'
      ? brand.createLogo(root.document, 'claude', { className: 'oca-claude-logo', size: 16 })
      : null;
    if (logo) line.appendChild(logo);
    else line.appendChild(element('span', 'oca-claude-wordmark', 'Claude'));
    line.appendChild(element('span', 'oca-model-name', modelDescription(review.modelId, t)));
    var route = review.kind === 'route' && review.modelId === 'native'
      ? t('Claude Code · 本机登录与配置', 'Claude Code · Local sign-in and settings')
      : t('本机 Magpie · OpenRouter', 'Local Magpie · OpenRouter');
    line.appendChild(element('span', 'oca-model-route', route));
    return line;
  }

  function validateCodexAccess(review, ownerId, options) {
    if (!review || typeof review !== 'object' || Array.isArray(review)) return false;
    var reviewKeys = [];
    try { reviewKeys = Reflect.ownKeys(review).map(function(key){ return String(key); }).sort(); } catch (_) { return false; }
    var currentId = typeof ownerId === 'string' ? ownerId : '';
    var sender = typeof review.fromId === 'string' ? readBot(options, review.fromId) : null;
    return review.kind === 'codex-access' && ['connect', 'delegate'].includes(review.scope) &&
      reviewKeys.join(',') === 'fromId,kind,scope' && !!currentId && review.fromId === currentId &&
      !!sender && !!displayName(sender.name, sender, review.fromId, '');
  }

  function note(review, t) {
    if (review.kind === 'codex-access' && review.scope === 'connect') {
      return t(
        '本轮仅查询你有权限访问的 Bot 与空间目录（名称和编号）、Claude 连接及可用模型。结果返回当前 Codex。本轮不会更改连接或发送消息。更改 Claude 连接或发送消息都需单独确认。',
        'This turn only reads the Bot and space directories you can access (names and IDs), the Claude connection, and available models. Results return to this Codex. This turn will not change connections or send messages. Changing a Claude connection or sending a message requires separate approval.'
      );
    }
    if (review.kind === 'codex-access' && review.scope === 'delegate') {
      return t(
        '本轮仅查询可用 Claude Bot 的名称和模型。结果返回当前 Codex。本轮不会更改设置或发送消息。后续发送消息仍需单独确认。',
        'This turn only reads the names and models of available Claude Bots. Results return to this Codex. It will not change settings or send a message. Sending a message later needs separate approval.'
      );
    }
    if (review.kind === 'peer') {
      return t(
        '通过本机 Magpie 发给 OpenRouter，可能收费。仅发送这段文字，不含文件和工具。回复会回到当前会话。',
        'Sent to OpenRouter via local Magpie. Charges may apply. Only this text is sent, with no files or tools. Replies return here.'
      );
    }
    if (review.modelId === 'native') {
      return t(
        '恢复后，这个 Bot 会继续使用原 Claude Code 登录和配置。当前任务不会重发。',
        'This Bot will resume its original Claude Code sign-in and settings. The current task won’t be resent.'
      );
    }
    return t(
      '批准后，这个 Bot 后续消息和上下文会经本机 Magpie 发给 OpenRouter，可能收费。当前任务不会重发。',
      'If approved, this Bot’s future messages and context go to OpenRouter via local Magpie. Charges may apply. The current task won’t be resent.'
    );
  }

  function render(review, options) {
    options = options || {};
    if (!review || typeof review !== 'object' || Array.isArray(review) ||
        !root.document || typeof root.document.createElement !== 'function') return null;
    if (review.kind === 'codex-access') {
      if (!validateCodexAccess(review, options.ownerId, options)) return null;
    } else if (!['route', 'peer'].includes(review.kind) ||
        typeof review.botId !== 'string' || !review.botId.trim()) return null;
    if (review.kind !== 'codex-access' &&
        !displayName(review.botName, readBot(options, review.botId), review.botId, '')) return null;
    if (review.kind === 'codex-access') {
      // The caller has validated this exact three-field projection against the request owner.
    } else {
    var original = review.kind === 'route' && review.modelId === 'native';
    if (!original && (typeof review.modelId !== 'string' || review.modelId.length > 118 ||
        !/^openrouter\/anthropic\/claude-(?:haiku|sonnet|opus)-\d+(?:[.-]\d+)*(?:-[a-z0-9]+)*$/.test(review.modelId))) return null;
    // Apply the same UTF-16 limit as the text-only host operation.
    if (review.kind === 'peer' && (typeof review.fromId !== 'string' || !review.fromId.trim() ||
        review.botId === review.fromId || !displayName(review.fromName, readBot(options, review.fromId), review.fromId, '') ||
        typeof review.instruction !== 'string' || !review.instruction.trim() || review.instruction.length > 1800)) return null;
    }
    var t = translator(options);
    var section = element('section', 'oca-review');
    section.dataset.kind = review.kind;
    section.setAttribute('aria-label', review.kind === 'peer'
      ? t('Claude 协作审批详情', 'Claude peer approval details')
      : review.kind === 'codex-access'
      ? t('Codex 查询 Claude 信息的审批详情', 'Codex Claude information access details')
      : t('Claude 路由审批详情', 'Claude route approval details'));

    var parties = element('div', 'oca-parties');
    parties.setAttribute('role', 'group');
    parties.setAttribute('aria-label', review.kind === 'peer'
      ? t('发起方与接收方', 'Sender and recipient') : review.kind === 'codex-access'
      ? t('本轮发起方', 'Source for this turn') : t('目标 Bot', 'Target Bot'));
    if (review.kind === 'peer') {
      parties.appendChild(party(review, options, t, 'from'));
      var arrow = element('span', 'oca-party-arrow', '→');
      arrow.setAttribute('aria-hidden', 'true');
      parties.appendChild(arrow);
      parties.appendChild(party(review, options, t, 'to'));
    } else if (review.kind === 'codex-access') {
      parties.appendChild(currentCodexParty(review, options, t));
    } else {
      parties.appendChild(party(review, options, t, 'to'));
    }
    section.append(parties, review.kind === 'codex-access' ? accessLine(t) : modelLine(review, t));

    if (review.kind === 'peer') {
      var instructionLabel = element('div', 'oca-instruction-heading');
      instructionLabel.appendChild(element('strong', '', t('完整原文', 'Full instruction')));
      if (Array.from(review.instruction).length > 500) {
        instructionLabel.appendChild(element('span', 'oca-instruction-hint',
          t('可在此区域滚动查看全文', 'Scroll here to review the full text')));
      }
      var instruction = element('div', 'oca-instruction');
      instruction.textContent = review.instruction;
      instruction.tabIndex = 0;
      instruction.setAttribute('role', 'region');
      instruction.setAttribute('aria-label', t('完整原文，可在此区域滚动查看', 'Full instruction, scrollable region'));
      section.append(instructionLabel, instruction);
    }

    section.appendChild(element('p', 'oca-note', note(review, t)));
    return section;
  }

  root.OpenBotClaudeApproval = Object.freeze({ render: render, validateCodexAccess: validateCodexAccess });
})(window);
