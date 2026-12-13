/* Resolve known local Agent brand assets and compose them with Bot identity. */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.OpenBotAgentBrand = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  var files = Object.freeze({
    dsh: 'dsh.svg', pi: 'pi.svg', legacy: 'legacy.svg', codex: 'codex.svg', claude: 'claude.svg',
    gemini: 'gemini.svg', kimi: 'kimi.svg', qwen: 'qwen.svg', grok: 'grok.svg', agy: 'agy.svg',
    opencode: 'opencode.svg', 'cursor-agent': 'cursor-agent.svg', goose: 'goose.svg', copilot: 'copilot.svg',
    amp: 'amp.svg', aider: 'aider.png', codebuddy: 'codebuddy.svg', cline: 'cline.svg', muse: 'muse.svg',
    openai: 'openai.svg', openclaw: 'openclaw.svg', hermes: 'hermes.svg', workbuddy: 'workbuddy.svg',
    generic: 'generic.svg'
  });
  var aliases = Object.freeze({
    'agent:codex': 'codex', codexhost: 'codex', 'codex-desktop': 'codex', 'codex-cli': 'codex', 'openai-codex': 'codex', 'agent:openai': 'openai',
    'agent:claude': 'claude', 'claude-code': 'claude',
    'agent:gemini': 'gemini', 'gemini-cli': 'gemini',
    'agent:kimi': 'kimi', 'kimi-code': 'kimi', 'kimi-cli': 'kimi',
    'agent:qwen': 'qwen', 'agent:grok': 'grok', 'agent:agy': 'agy', 'antigravity': 'agy',
    'agent:pi': 'pi', 'agent:opencode': 'opencode', 'agent:cursor-agent': 'cursor-agent', 'cursor': 'cursor-agent',
    'agent:goose': 'goose', 'agent:copilot': 'copilot', 'agent:amp': 'amp', 'agent:aider': 'aider',
    'agent:codebuddy': 'codebuddy', 'agent:cline': 'cline', 'agent:muse': 'muse',
    'agent:workbuddy': 'workbuddy', 'work-buddy': 'workbuddy', 'agent:hermes': 'hermes', 'agent:openclaw': 'openclaw',
    deepseek: 'dsh', 'bot-studio': 'legacy', 'bot studio': 'legacy', botstudio: 'legacy',
    openbot: 'legacy', local: 'legacy', 'grok-bot': 'grok'
  });

  function brandId(value) {
    var raw = String(value || '').trim().toLowerCase();
    var id = Object.prototype.hasOwnProperty.call(aliases, raw) ? aliases[raw] : raw;
    return Object.prototype.hasOwnProperty.call(files, id) ? id : 'generic';
  }

  function assetPaths(value) {
    var id = brandId(value);
    return { brand: id, light: 'assets/agent-logos/' + files[id], dark: 'assets/agent-logos/' + files[id] };
  }

  // Callers pass only paths resolved from the bundled, allow-listed tables.
  // Mirroring the local asset to CSS content keeps repeated inline paints
  // stable while src remains available for img semantics and load/error events.
  function setBundledImageSource(image, path, preservePicture) {
    if (!image) return;
    var style = image.style;
    if (style && (typeof style === 'object' || typeof style === 'function')) {
      style.content = path && !preservePicture ? 'url("' + path + '")' : '';
    }
    if (path) image.src = path;
  }

  function createLogo(doc, value, options) {
    if (!doc || typeof doc.createElement !== 'function') return null;
    options = options || {};
    var paths = assetPaths(value);
    var wrap = doc.createElement('span');
    wrap.className = ['ob-agent-brand-logo', options.className || ''].filter(Boolean).join(' ');
    wrap.setAttribute('data-brand', paths.brand);
    if (options.label) {
      wrap.setAttribute('role', 'img');
      wrap.setAttribute('aria-label', String(options.label));
    } else wrap.setAttribute('aria-hidden', 'true');

    var picture = doc.createElement('picture');
    picture.className = 'ob-agent-brand-picture';
    var darkSource = null;
    if (paths.dark !== paths.light) {
      darkSource = doc.createElement('source');
      darkSource.media = '(prefers-color-scheme: dark)';
      darkSource.srcset = paths.dark;
      picture.appendChild(darkSource);
    }
    var image = doc.createElement('img');
    image.alt = '';
    image.width = options.size || 24;
    image.height = options.size || 24;
    // These are small local marks. Chat replaces its nodes during streaming,
    // so src alone can leave an empty slot for a whole render cycle.
    image.decoding = 'sync';
    setBundledImageSource(image, paths.light, paths.dark !== paths.light);
    picture.appendChild(image);
    wrap.appendChild(picture);

    var fallback = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    fallback.setAttribute('class', 'ob-agent-brand-fallback');
    fallback.setAttribute('data-visual-fallback', 'neutral');
    fallback.setAttribute('viewBox', '0 0 24 24');
    fallback.setAttribute('aria-hidden', 'true');
    fallback.setAttribute('focusable', 'false');
    [[8, 8], [16, 8], [8, 16], [16, 16]].forEach(function (point) {
      var circle = doc.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('cx', point[0]);
      circle.setAttribute('cy', point[1]);
      circle.setAttribute('r', '2.4');
      circle.setAttribute('fill', 'currentColor');
      fallback.appendChild(circle);
    });
    wrap.appendChild(fallback);
    image.addEventListener('error', function () {
      if (!image.dataset.fallback && paths.brand !== 'generic') {
        image.dataset.fallback = 'true';
        if (darkSource) darkSource.removeAttribute('srcset');
        setBundledImageSource(image, 'assets/agent-logos/generic.svg');
      } else {
        setBundledImageSource(image, '');
        image.hidden = true;
        wrap.classList.add('is-fallback');
      }
    });
    return wrap;
  }

  // Use a known local mark next to the visible name. Never infer an
  // executor from free text, a Bot's nickname or an endpoint.
  function prependExecutor(container, executorId) {
    if (!container || !executorId || brandId(executorId) === 'generic') return;
    const icon = createLogo(container.ownerDocument,executorId,{className:'ob-executor-inline',size:13});
    if (icon) container.prepend(icon);
  }

  // Only bundled, allow-listed marks may be loaded by a settings row. Display
  // names, remote endpoint strings and Bot names never become asset paths.
  var clients = Object.freeze({
    chatbox: 'scenario-logos/chatbox.png', 'cherry-studio': 'scenario-logos/cherry-studio.png',
    feishu: 'app-logos/feishu.png', weixin: 'app-logos/weixin.svg', clawbot: 'app-logos/weixin.svg',
    'wechat-kf': 'scenario-logos/wechat-kf.png', telegram: 'app-logos/telegram.svg',
    mcp: 'scenario-logos/mcp.png', studio: 'openbot-icon.svg'
  });
  function createClientMark(doc, id, options) {
    options = options || {};
    var size = Number(options.size) || 20;
    var mark;
    if (Object.prototype.hasOwnProperty.call(clients, id)) {
      mark = doc.createElement('span');
      mark.className = 'ob-client-mark';
      mark.dataset.brand = id;
      mark.setAttribute('aria-hidden','true');
      var img = doc.createElement('img');
      img.alt = '';
      img.width = img.height = size;
      setBundledImageSource(img, 'assets/' + clients[id]);
      img.addEventListener('error', function () {
        mark.replaceChildren(createLogo(doc,'generic',{ size:size }));
      }, {once:true});
      mark.appendChild(img);
    } else {
      mark = createLogo(doc,id,{size:size});
      mark.classList.add('ob-client-mark');
    }
    if (options.className) mark.classList.add(options.className);
    if (mark.style && typeof mark.style.setProperty === 'function') {
      mark.style.setProperty('--ob-client-size', size + 'px');
    }
    return mark;
  }
  // The sidebar resolves duplicate artwork, user-picked skins and palettes.
  // All Bot labels must use the same resolved face, including small inline ones.
  var appearanceFor = null;
  function bindBotAppearance(resolve) {
    appearanceFor = typeof resolve === 'function' ? resolve : null;
  }
  function createBotAgentIdentity(doc, options) {
    options = options || {};
    var wrap = doc.createElement('span');
    wrap.className = ['ob-agent-bot-identity', options.className || ''].filter(Boolean).join(' ');
    var bot = options.bot;
    if (bot) {
      var avatar = doc.createElement('span');
      avatar.className = 'ob-agent-bot-avatar';
      avatar.setAttribute('aria-hidden', 'true');
      var avatars = options.avatars || (typeof window === 'object' && window.OpenBotAvatars);
      if (avatars && typeof avatars.markup === 'function') {
        var appearance = appearanceFor && bot.id ? appearanceFor(bot.id) : null;
        avatar.innerHTML = avatars.markup(appearance?.avatar || bot.avatar, appearance?.color || bot.color, {
          size: options.botSize || 'mini', identity:appearance?.identity,
          skin:appearance?.skin || bot.avatarSkin, palette:appearance?.palette || bot.avatarPalette
        }) || '';
      }
      if (avatar.firstChild) wrap.appendChild(avatar);
      if (options.showBotName !== false) {
        var name = doc.createElement('span');
        name.className = 'ob-agent-bot-name';
        name.textContent = String(bot.name || bot.id || 'BOT');
        name.setAttribute('data-identity-kind', 'bot');
        wrap.appendChild(name);
      }
    }
    if (options.executorId) {
      var logo = createLogo(doc, options.executorId, { className: 'ob-agent-bot-executor', label: options.executorLabel });
      if (logo) wrap.appendChild(logo);
    }
    return wrap;
  }

  return Object.freeze({
    brands: Object.freeze(Object.keys(files).filter(function (id) { return id !== 'generic'; })),
    brandId: brandId,
    assetPaths: assetPaths,
    createLogo: createLogo,
    prependExecutor: prependExecutor,
    createClientMark: createClientMark,
    bindBotAppearance: bindBotAppearance,
    createBotAgentIdentity: createBotAgentIdentity
  });
});
