/* OpenBot · Theme Skin & Mascot Market Controller.
 * Provides interactive Live Playground, multi-series character browsing,
 * per-character Material (Vector/Clay/Felt/Pixel) & 5-Palette switching,
 * one-click companion pinning, and DSH plugin upload support.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OpenBotSkinMarket = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const doc = typeof document !== 'undefined' ? document : null;
  const tr = (zh, en, params) => {
    const i18n = typeof window === 'object' && window.OpenBotI18n;
    return i18n && typeof i18n.t === 'function' ? i18n.t(zh, en, params) : zh;
  };

  function escapeHtml(value) {
    if (root.OpenBotBrowser && typeof root.OpenBotBrowser.escapeHtml === 'function') {
      return root.OpenBotBrowser.escapeHtml(value);
    }
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }

  function safeColor(value) {
    return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? String(value) : '#075BFF';
  }

  function seriesBadgeSvg(seriesId) {
    const id = String(seriesId || '');
    const wrap = (body) => `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:block;flex:0 0 13px">${body}</svg>`;
    if (id === 'cats') return wrap('<path d="M3 7V3.2l2.6 2.1a5.4 5.4 0 0 1 4.8 0L13 3.2V7c.7.9 1 2 1 3.2C14 12.6 11.3 14 8 14s-6-1.4-6-3.8c0-1.2.3-2.3 1-3.2Z"/><circle cx="6.2" cy="9.4" r=".7" fill="currentColor" stroke="none"/><circle cx="9.8" cy="9.4" r=".7" fill="currentColor" stroke="none"/>');
    if (id === 'bot-studio') return wrap('<path d="M4.5 11.5c0-1.7 1.4-2.5 3.5-2.5s3.5-.8 3.5-2.5S10 4 8 4C5.8 4 4.5 5 4.5 6.4"/><circle cx="10" cy="5.8" r=".7" fill="currentColor" stroke="none"/><path d="M4.5 11.5h5"/>');
    if (id === 'ai-pals') return wrap('<path d="M8 2.3l1.3 3.4 3.4 1.3-3.4 1.3L8 11.7 6.7 8.3 3.3 7l3.4-1.3Z"/>');
    if (id === 'dogs') return wrap('<path d="M4 6.5L2.6 4.2c-.3-.5.2-1.1.8-.9L6 4.3a5.4 5.4 0 0 1 4 0l2.6-1c.6-.2 1.1.4.8.9L12 6.5V10c0 2.1-1.8 3.6-4 3.6S4 12.1 4 10Z"/><path d="M7.2 10.2h1.6"/>');
    if (id === 'shapes') return wrap('<polygon points="8,2.2 13.6,8 8,13.8 2.4,8"/>');
    if (id === 'fruits') return wrap('<path d="M8 4.5C5.2 4.5 3.5 6.4 3.5 9c0 2.8 2.2 4.8 4.5 4.8s4.5-2 4.5-4.8c0-2.6-1.7-4.5-4.5-4.5Z"/><path d="M8 4.5c0-1.3.9-2.2 2.2-2.4"/>');
    if (id === 'agents') return wrap('<rect x="3" y="3.5" width="10" height="9" rx="2"/><path d="M5.5 7l2 1.5-2 1.5M8.7 10h2"/>');
    return wrap('<circle cx="8" cy="8" r="4.5"/>');
  }

  function materialIconSvg(matId) {
    const id = String(matId || '');
    const wrap = (body) => `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:block;flex:0 0 12px">${body}</svg>`;
    if (id === 'vector') return wrap('<path d="M3 12L12.2 2.8M12.2 2.8H7.5M12.2 2.8v4.7"/>');
    if (id === 'clay') return wrap('<circle cx="8" cy="8" r="4.8"/>');
    if (id === 'felt') return wrap('<rect x="3" y="3" width="10" height="10" rx="3"/><path d="M5.5 6.5h5M5.5 9.5h5"/>');
    if (id === 'pixel') return wrap('<rect x="3.2" y="3.2" width="4" height="4"/><rect x="8.8" y="3.2" width="4" height="4"/><rect x="3.2" y="8.8" width="4" height="4"/><rect x="8.8" y="8.8" width="4" height="4"/>');
    return wrap('<circle cx="8" cy="8" r="3.5"/>');
  }

  function renderCleanTextBadge(raw) {
    const stripped = String(raw || '')
      .replace(/[0-9#*]\uFE0F?\u20E3/gu, '')
      .replace(/\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u200D\uFE0E\uFE0F]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
    return stripped ? `<span>${escapeHtml(stripped)}</span>` : '';
  }

  let activeSeriesId = 'cats';
  const cardSelection = new Map();
  const materialOperations = new Set();
  const materialMessages = new Map();

  function playSoundFor(charId, material) {
    if (typeof window === 'undefined') return;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const now = ctx.currentTime;
      const mat = String(material || 'vector').toLowerCase();
      if (mat === 'clay') {
        // Tactile ceramic tap + soft bounce
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(520, now);
        osc.frequency.exponentialRampToValueAtTime(760, now + 0.05);
        osc.frequency.exponentialRampToValueAtTime(480, now + 0.14);
        gain.gain.setValueAtTime(0.055, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.15);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(now); osc.stop(now + 0.15);
      } else if (mat === 'felt') {
        // Warm cozy marimba thump
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(360, now);
        osc.frequency.exponentialRampToValueAtTime(440, now + 0.07);
        gain.gain.setValueAtTime(0.05, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(now); osc.stop(now + 0.18);
      } else if (mat === 'pixel' || charId === 'clawd' || charId.includes('spark') || charId.includes('gem') || charId.includes('saturn') || charId.includes('whale') || charId.includes('star')) {
        // Retro 8-bit cute pixel arpeggio
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'square';
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.setValueAtTime(659.25, now + 0.05);
        osc.frequency.setValueAtTime(783.99, now + 0.10);
        gain.gain.setValueAtTime(0.03, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.20);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(now); osc.stop(now + 0.20);
      } else if (charId.includes('cat') || charId === 'opcat') {
        // Cute kitten meow
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(680, now);
        osc.frequency.exponentialRampToValueAtTime(860, now + 0.08);
        osc.frequency.exponentialRampToValueAtTime(560, now + 0.24);
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.linearRampToValueAtTime(0.045, now + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(now); osc.stop(now + 0.25);
      } else if (charId.includes('dog')) {
        // Friendly dog bark boop
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(340, now);
        osc.frequency.exponentialRampToValueAtTime(480, now + 0.05);
        osc.frequency.exponentialRampToValueAtTime(260, now + 0.16);
        gain.gain.setValueAtTime(0.05, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.17);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(now); osc.stop(now + 0.17);
      } else {
        // Soft mochi boop
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(420, now);
        osc.frequency.exponentialRampToValueAtTime(560, now + 0.08);
        gain.gain.setValueAtTime(0.04, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(now); osc.stop(now + 0.12);
      }
    } catch (_) {}
  }

  function showToast(msg) {
    if (!doc) return;
    let toast = doc.getElementById('skin-market-toast');
    if (!toast) {
      toast = doc.createElement('div');
      toast.id = 'skin-market-toast';
      toast.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:rgba(24,26,36,0.92);color:#fff;padding:8px 16px;border-radius:20px;font-size:12.5px;font-weight:600;z-index:99999;box-shadow:0 6px 18px rgba(0,0,0,0.25);pointer-events:none;transition:opacity 200ms ease;';
      doc.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.style.opacity = '1';
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => { toast.style.opacity = '0'; }, 2400);
  }

  const mountedContainers = new Set();

  function renderMountedMarkets() {
    mountedContainers.forEach(target => {
      if (!doc.contains || doc.contains(target)) renderMarket(target);
      else mountedContainers.delete(target);
    });
  }
  let dialogDom = null;
  let dialogOpener = null;
  let dialogOnClose = null;
  let dialogKeyHandler = null;

  // Keep each host (Settings and the standalone dialog) independent. A delayed
  // mount read must not overwrite a more recent event or action receipt.
  function updateCompanionBadge(container, st) {
    if (!container) return;
    container._companionRead = null;
    const textEl = container.querySelector('[data-skin-el="status-text"]');
    const dot = container.querySelector('.skin-market-dot');
    if (!textEl || !dot) return;
    const known = st && typeof st.enabled === 'boolean';
    const count = known ? (Array.isArray(st.pinnedBots) ? st.pinnedBots.length : (st.botId ? 1 : 0)) : 0;
    const enabled = Boolean(known && st.enabled);
    dot.classList.toggle('active', enabled);
    const bridge = companionBridge();
    const canRead = typeof bridge?.desktopCompanionStatus === 'function';
    const canSummon = typeof bridge?.setDesktopCompanion === 'function';
    const canRecall = canSummon || typeof bridge?.recallAllDesktopCompanions === 'function';
    const recall = container.querySelector('[data-skin-el="recall-all"]');
    const summon = container.querySelector('[data-skin-el="summon-all"]');
    const retry = container.querySelector('[data-skin-el="retry-status"]');
    if (recall) recall.hidden = !enabled || !canRecall;
    if (summon) summon.hidden = enabled || !count || !canSummon;
    if (retry) { retry.hidden = Boolean(known || !canRead); retry.disabled = false; }
    if (!known) {
      textEl.textContent = canRead ? tr('未能获取桌宠状态', 'Could not load pet status') : tr('桌宠仅在桌面端可用', 'Pets require the desktop app');
    } else if (enabled) {
      textEl.textContent = count ? tr(`桌面上有 ${count} 只桌宠`, `${count} pets on desktop`, { count }) : tr('桌宠已开启', 'Pets enabled');
    } else {
      textEl.textContent = count ? tr(`已收回 ${count} 只桌宠`, `${count} pets recalled`, { count }) : tr('尚未选择桌宠', 'No pets selected');
    }
  }

  function readCompanionStatus(container) {
    const bridge = companionBridge();
    if (typeof bridge?.desktopCompanionStatus !== 'function') {
      updateCompanionBadge(container, null);
      return;
    }
    const token = {};
    container._companionRead = token;
    const retry = container.querySelector('[data-skin-el="retry-status"]');
    if (retry) retry.disabled = true;
    const finish = status => {
      if (container._companionRead !== token) return;
      if (retry) retry.disabled = false;
      updateCompanionBadge(container, status);
    };
    Promise.resolve().then(() => bridge.desktopCompanionStatus()).then(finish, () => finish(null));
  }

  function updateAllCompanionBadges(st) {
    if (!st) return;
    mountedContainers.forEach(item => {
      if (item && (!doc || !doc.contains || doc.contains(item))) updateCompanionBadge(item, st);
    });
  }

  function companionBridge() {
    return root.grokbot || root.openbot || null;
  }

  function applyCompanionStatus(status) {
    if (status && typeof root.applyDesktopCompanionStatus === 'function') {
      root.applyDesktopCompanionStatus(status);
    }
    return status;
  }

  function pinKey(pin) {
    return String(pin && pin.botId || '') + '\u0000' + String(pin && pin.avatar || '');
  }

  function validPinnedBots(value) {
    return Array.isArray(value) ? value.filter(pin => pin && typeof pin.botId === 'string' && pin.botId) : [];
  }

  async function pinCompanionForBot(botId, avatar, placement, opts) {
    const bridge = companionBridge();
    if (!bridge || typeof botId !== 'string' || !botId || typeof avatar !== 'string' || !/^(?:pal|studio|agent)-[a-z0-9_.-]+$/i.test(avatar)) {
      throw new Error('COMPANION_PIN_CONTEXT_REQUIRED');
    }
    const target = { botId, avatar };
    if (opts && typeof opts.skin === 'string' && opts.skin && opts.skin !== 'vector') target.skin = opts.skin;
    if (opts && typeof opts.palette === 'string' && opts.palette && opts.palette !== 'auto') target.palette = opts.palette;
    let status;
    if (typeof bridge.desktopCompanionStatus === 'function' && typeof bridge.setDesktopCompanion === 'function') {
      const current = await bridge.desktopCompanionStatus();
      const pins = validPinnedBots(current && current.pinnedBots);
      const rest = pins.filter(pin => pinKey(pin) !== pinKey(target));
      let next;
      if (placement === 'primary') {
        next = [target, ...rest];
      } else if (placement === 'secondary') {
        next = rest.length ? [rest[0], target, ...rest.slice(1)] : [target];
      } else {
        next = [...rest, target];
      }
      status = await bridge.setDesktopCompanion(true, { pinnedBots: next, singleOnly: false });
    } else if (typeof bridge.setDesktopCompanionPinned === 'function') {
      status = await bridge.setDesktopCompanionPinned({ botId, avatar, ...(target.skin ? { skin: target.skin } : {}), ...(target.palette ? { palette: target.palette } : {}), action: 'pin' });
    } else {
      throw new Error('COMPANION_PIN_UNAVAILABLE');
    }
    if (!status || !status.enabled || !Array.isArray(status.pinnedBots) ||
        !status.pinnedBots.some(pin => pinKey(pin) === pinKey(target))) {
      throw new Error('COMPANION_PIN_NOT_CONFIRMED');
    }
    return applyCompanionStatus(status);
  }

  function avatarIdForChar(charId) {
    const s = String(charId || '');
    if (/^(?:studio|agent|pal)-[a-z0-9_.-]+$/i.test(s)) return s;
    return 'pal-' + s;
  }

  function resolveCharacter(id, pack, charsApi, studioApi, agentApi) {
    const meta = pack && pack.characterMeta && typeof pack.characterMeta === 'object' ? pack.characterMeta[id] : null;
    const studioChar = studioApi && Array.isArray(studioApi.characters) ? studioApi.characters.find(c => c.id === id) : null;
    const agentChar = agentApi && Array.isArray(agentApi.characters) ? agentApi.characters.find(c => c.id === id) : null;
    const palChar = charsApi && Array.isArray(charsApi.characters) ? charsApi.characters.find(c => c.id === id) : null;
    if (!meta && !studioChar && !agentChar && !palChar) return null;
    return {
      id,
      name: (meta && typeof meta.name === 'string' && meta.name) || (studioChar && studioChar.name) || (agentChar && agentChar.name) || (palChar && palChar.name) || id,
      color: (meta && typeof meta.color === 'string' && meta.color) || (studioChar && studioChar.tone) || (palChar && palChar.color) || '#075BFF',
      note: (meta && typeof meta.note === 'string' && meta.note) || (studioChar && studioChar.desc) || (agentChar ? tr('Agent 专属形象 · 支持矢量/软陶/羊毛毡', 'Agent avatar · Vector/Clay/Felt') : '') || (palChar && palChar.note) || ''
    };
  }

  function fallbackSanitizeAssetUri(uri) {
    if (typeof uri !== 'string') return null;
    const trimmed = uri.trim();
    if (!trimmed || trimmed.length > 262144 || /[\r\n\0"'<>\\]/.test(trimmed)) return null;
    if (!trimmed.includes('..') && !trimmed.includes('//') && /^assets\/[a-z0-9/_.-]+\.(?:svg|png|webp|gif)$/i.test(trimmed)) return trimmed;
    if (/^data:image\/(?:png|webp|jpeg|gif);base64,[a-z0-9+/=]+$/i.test(trimmed)) return trimmed;
    return null;
  }

  function getSelectionForChar(charId, currentBot, pack, registry) {
    const existing = cardSelection.get(charId);
    const defaultMat = (pack && pack.material && registry && typeof registry.normalizeMaterial === 'function')
      ? registry.normalizeMaterial(pack.material)
      : 'vector';
    if (existing) return existing;
    const targetAvatar = avatarIdForChar(charId);
    if (currentBot && currentBot.avatar === targetAvatar) {
      return {
        skin: (registry && typeof registry.normalizeMaterial === 'function') ? registry.normalizeMaterial(currentBot.avatarSkin || defaultMat) : (currentBot.avatarSkin || defaultMat),
        palette: (registry && typeof registry.normalizePalette === 'function') ? registry.normalizePalette(currentBot.avatarPalette || 'auto') : (currentBot.avatarPalette || 'auto')
      };
    }
    return { skin: defaultMat, palette: 'auto' };
  }

  function renderCharacterStage(c, pack, registry, charsApi, studioApi, selection) {
    const sel = selection || { skin: 'vector', palette: 'auto' };
    const skin = sel.skin || 'vector';
    const palette = sel.palette || 'auto';
    const baseColor = safeColor(c.color);

    // 1. Non-vector material asset resolution (Clay / Felt / Pixel / Custom)
    if (skin !== 'vector' && registry && typeof registry.resolveMaterialAsset === 'function') {
      const matUri = registry.resolveMaterialAsset(c.id, skin, 'large', pack);
      if (matUri) {
        const filter = (palette !== 'auto' && typeof registry.computePaletteFilter === 'function')
          ? registry.computePaletteFilter(palette, baseColor)
          : '';
        const filterStyle = filter ? ` style="filter:${escapeHtml(filter)}"` : '';
        return `<img class="skin-card-stage-img skin-card-stage-img--material" src="${escapeHtml(matUri)}" alt="${escapeHtml(c.name)}" width="84" height="84" loading="lazy" decoding="async"${filterStyle} />`;
      }
    }

    // 2. Custom pack asset URI fallback
    const rawAsset = pack && pack.characterAssets && typeof pack.characterAssets === 'object' ? pack.characterAssets[c.id] : null;
    let safeUri = rawAsset
      ? (registry && typeof registry.sanitizeAssetUri === 'function' ? registry.sanitizeAssetUri(rawAsset) : fallbackSanitizeAssetUri(rawAsset))
      : null;
    if (safeUri) {
      const filter = (palette !== 'auto' && registry && typeof registry.computePaletteFilter === 'function')
        ? registry.computePaletteFilter(palette, baseColor)
        : '';
      const filterStyle = filter ? ` style="filter:${escapeHtml(filter)}"` : '';
      return `<img class="skin-card-stage-img" src="${escapeHtml(safeUri)}" alt="${escapeHtml(c.name)}" width="84" height="84" loading="lazy" decoding="async"${filterStyle} />`;
    }

    // 3. Bot Studio official family vector
    const pColors = (palette !== 'auto' && registry && typeof registry.resolvePaletteColors === 'function')
      ? registry.resolvePaletteColors(palette, baseColor)
      : null;
    if (studioApi) {
      if (pColors && typeof studioApi.svg === 'function') {
        const inlineSvg = studioApi.svg(c.id, { body: pColors.body, deep: pColors.deep, soft: pColors.soft, size: 84 });
        if (inlineSvg) return inlineSvg;
      }
      if (typeof studioApi.fileFor === 'function') {
        const studioFile = studioApi.fileFor(c.id);
        if (studioFile && !String(studioFile).includes('..') && /^[a-z0-9/_.-]+\.(?:svg|png|webp|gif)$/i.test(studioFile)) {
          return `<img class="skin-card-stage-img" src="assets/bot-studio/${escapeHtml(studioFile)}" alt="${escapeHtml(c.name)}" width="84" height="84" loading="lazy" decoding="async" />`;
        }
      }
    }

    // 4. Agent HUD icons
    if (String(c.id || '').startsWith('agent-')) {
      const key = String(c.id).slice(6);
      const filter = (palette !== 'auto' && registry && typeof registry.computePaletteFilter === 'function')
        ? registry.computePaletteFilter(palette, baseColor)
        : '';
      const filterStyle = filter ? ` style="filter:${escapeHtml(filter)}"` : '';
      return `<img class="skin-card-stage-img skin-card-stage-agent-light" src="assets/agent-hud/${escapeHtml(key)}-light.png" alt="${escapeHtml(c.name)}" width="84" height="84" loading="lazy" decoding="async"${filterStyle} />`;
    }

    // 5. Companion family inline SVG with optional dynamic palette CSS variables
    const rawSvg = charsApi && typeof charsApi.svg === 'function' ? charsApi.svg(c.id, { state: 'idle', size: 84 }) : '';
    if (pColors && rawSvg) {
      return `<span class="skin-card-svg-tint" style="--ob-avatar-body-fill:${escapeHtml(pColors.body)};--ob-avatar-detail-fill:${escapeHtml(pColors.deep)};--ob-avatar-shadow-fill:${escapeHtml(pColors.deep)};">${rawSvg}</span>`;
    }
    return rawSvg;
  }

  function renderMaterialControls(c, pack, registry, selection) {
    const materials = registry && typeof registry.getAvailableMaterials === 'function'
      ? registry.getAvailableMaterials(c.id, pack)
      : [{ id: 'vector', name: tr('矢量', 'Vector'), icon: '' }];
    const palettes = (registry && Array.isArray(registry.PALETTES)) ? registry.PALETTES : [];
    const showMaterials = materials.length > 1;
    const matHtml = showMaterials ? `
      <div class="skin-card-materials" role="group" aria-label="${tr('材质皮肤', 'Material Skin')}">
        ${materials.map(m => {
          const missing = registry.isMaterialInstalled?.(m.id) === false &&
            !registry.resolveMaterialAsset(c.id, m.id, 'small', pack);
          const missingHint = tr(
            `未下载${m.name}材质包，请先在上方“可选材质包”下载或导入`,
            `${m.name} material pack is not installed — download or import it above first`
          );
          const label = missing ? missingHint : (m.desc || m.name);
          return `
          <button type="button" class="skin-card-mat-btn" data-skin-material="${escapeHtml(m.id)}" data-active="${selection.skin === m.id && !missing}" aria-pressed="${selection.skin === m.id && !missing}" title="${escapeHtml(label)}"${missing ? ` aria-description="${escapeHtml(missingHint)}" disabled` : ''}>
            ${materialIconSvg(m.id)}<span>${escapeHtml(m.name)}</span>
          </button>
        `;
        }).join('')}
      </div>` : '';

    const palHtml = palettes.length ? `
      <div class="skin-card-palettes" role="group" aria-label="${tr('品牌色板', 'Brand Palette')}">
        ${palettes.map(p => `
          <button type="button" class="skin-card-pal-dot" data-skin-palette="${escapeHtml(p.id)}" data-active="${selection.palette === p.id}" aria-pressed="${selection.palette === p.id}" title="${escapeHtml(p.name)}" aria-label="${escapeHtml(p.name)}" style="background:${escapeHtml(p.swatch || p.hex || '#888')}"></button>
        `).join('')}
      </div>` : '';

    return matHtml + palHtml;
  }

  function materialPackControls(registry) {
    if (!root.openbotSkinMaterials?.install || !registry.materialPackStatus) return '';
    return `<details class="skin-material-disclosure"><summary>${tr('可选材质包', 'Optional material packs')}</summary>
    <section class="skin-material-packs" aria-label="${tr('可选材质包', 'Optional material packs')}">
      ${registry.materialPackStatus().map(pack => {
        const name = registry.MATERIALS.find(material => material.id === pack.id)?.name || pack.id;
        const busy = materialOperations.has(pack.id);
        const status = materialMessages.get(pack.id) || (pack.installed
          ? tr('已安装', 'Installed')
          : pack.bytes ? Math.ceil(pack.bytes / 1024) + ' KB' : '');
        return `<div class="skin-material-pack" data-material-pack-row="${pack.id}">
          <div><strong>${escapeHtml(name)}</strong><span role="status">${escapeHtml(status)}</span></div>
          ${pack.installed
            ? `<button type="button" class="skin-market-dev-upload-btn" data-material-pack-action="remove" ${busy ? 'disabled' : ''}>${tr('移除', 'Remove')}</button>`
            : `<button type="button" class="skin-market-dev-upload-btn" data-material-pack-action="download" ${busy ? 'disabled' : ''}>${tr('下载', 'Download')}</button>
               <button type="button" class="skin-market-dev-upload-btn" data-material-pack-action="import" ${busy ? 'disabled' : ''}>${tr('从文件安装', 'Install from file')}</button>`}
        </div>`;
      }).join('')}
    </section></details>`;
  }

  function bindMaterialPackControls(container, registry) {
    container.querySelectorAll('[data-material-pack-action]').forEach(button => {
      button.addEventListener('click', async () => {
        const row = button.closest('[data-material-pack-row]');
        const id = row.dataset.materialPackRow;
        const action = button.dataset.materialPackAction;
        if (materialOperations.has(id)) return;
        materialOperations.add(id);
        materialMessages.set(id, action === 'remove' ? tr('正在移除…', 'Removing…') : tr('正在安装…', 'Installing…'));
        row.querySelector('[role="status"]').textContent = materialMessages.get(id);
        // Keep the focused control mounted while the native file chooser or download is active.
        row.querySelectorAll('button').forEach(control => control.setAttribute('aria-disabled', 'true'));
        const bridge = root.openbotSkinMaterials;
        try {
          const result = action === 'remove'
            ? await bridge.uninstall({ id })
            : await bridge.install({ id, local: action === 'import' });
          if (!result?.canceled) {
            if (!result?.ok || !Array.isArray(result.packs)) throw new Error('Missing material pack receipt');
            registry.updateMaterialPackStatus(result.packs);
          }
          materialMessages.delete(id);
        } catch (_) {
          materialMessages.set(id, action === 'remove'
            ? tr('移除失败，请重试', 'Could not remove. Try again.')
            : action === 'download'
              ? tr('下载失败，可从发行文件安装', 'Download failed. You can install from the release file.')
              : tr('安装失败，请检查所选发行文件', 'Install failed. Check the selected release file.'));
        } finally {
          materialOperations.delete(id);
          renderMountedMarkets();
        }
      });
    });
  }

  function renderMarket(container, opts) {
    if (!container || !doc) return;
    const registry = root.OpenBotSkinRegistry;
    const charsApi = root.OpenBotCharacters;
    const studioApi = root.OpenBotStudioAvatars || null;
    const agentApi = root.OpenBotAgentAvatars || null;
    if (!registry || !charsApi) return;

    const inDialog = Boolean(opts && opts.inDialog) || Boolean(container._skinInDialog);
    if (inDialog) container._skinInDialog = true;
    mountedContainers.add(container);
    const idAttr = name => inDialog ? '' : ` id="${name}"`;
    const actionFocus = doc.activeElement?.closest?.('[data-material-pack-action]');
    const focusedPack = actionFocus && container.contains?.(actionFocus) ? actionFocus.closest('[data-material-pack-row]')?.dataset.materialPackRow : null;

    const packs = registry.listSkinPacks();
    const currentPack = registry.getSkinPack(activeSeriesId) || packs[0];
    const charIds = currentPack.characters || [];
    const characters = charIds.map(id => resolveCharacter(id, currentPack, charsApi, studioApi, agentApi)).filter(Boolean);
    const currentBot = typeof root.activeBot === 'function' ? root.activeBot() : null;
    const currentBotAvatar = currentBot && typeof currentBot.avatar === 'string' ? currentBot.avatar : '';
    const currentBotSkin = currentBot && typeof currentBot.avatarSkin === 'string' && currentBot.avatarSkin ? currentBot.avatarSkin : 'vector';
    const currentBotPalette = currentBot && typeof currentBot.avatarPalette === 'string' && currentBot.avatarPalette ? currentBot.avatarPalette : 'auto';
    const currentBotMiniAvatar = currentBot && root.OpenBotAvatars && typeof root.OpenBotAvatars.markup === 'function'
      ? root.OpenBotAvatars.markup(currentBot.avatar, safeColor(currentBot.color), { size: 'list', pose: 'idle', skin: currentBotSkin, palette: currentBotPalette })
      : '';
    const targetBotChip = currentBot ? `
      <span class="skin-market-target-bot" data-skin-el="target-bot">
        <span class="skin-market-target-label">${tr('当前 Bot', 'Current Bot')}</span>
        <span class="skin-market-target-avatar" aria-hidden="true">${currentBotMiniAvatar}</span>
        <strong class="skin-market-target-name">${escapeHtml(currentBot.name || currentBot.id)}</strong>
      </span>` : '';

    const labels = new Map([
      ['cats', tr('猫咪', 'Cats')], ['bot-studio', 'Bot Studio'], ['ai-pals', tr('AI 伙伴', 'AI pals')],
      ['dogs', tr('狗狗', 'Dogs')], ['shapes', tr('几何', 'Shapes')], ['fruits', tr('果蔬', 'Produce')],
      ['agents', tr('执行器', 'Agents')]
    ]);
    const group = inDialog ? 'ob-skin-dialog-characters' : 'skin-market-grid';
    const headerTitleBlock = `
    <div class="skin-market-title-area${inDialog ? ' skin-market-title-area--dialog' : ''}">
      ${inDialog ? '' : `<h3>${tr('头像与桌宠', 'Avatars & pets')}</h3>`}
      ${targetBotChip}
    </div>`;
    const openCard = container.querySelector('details.skin-card-customize[open]')?.closest('.skin-card')?.dataset.charId;
    const activeControl = container.contains?.(doc.activeElement) ? doc.activeElement : null;
    const activeCard = activeControl?.closest('.skin-card')?.dataset.charId;
    const focusedSeries = Boolean(activeControl?.closest('.skin-market-tab-btn'));
    const expandedPacks = Boolean(container.querySelector('.skin-material-disclosure[open]'));
    const bridge = companionBridge();
    const canPin = typeof bridge?.setDesktopCompanionPinned === 'function' ||
      (typeof bridge?.desktopCompanionStatus === 'function' && typeof bridge?.setDesktopCompanion === 'function');

    const html = `
<div class="skin-market-section${inDialog ? ' skin-market-section--dialog' : ''}"${idAttr('skin-market-root')}>
  <div class="skin-market-header">
    ${headerTitleBlock}
    <div class="skin-market-header-actions">
      <div class="skin-market-pet-badge" data-skin-el="pet-badge"${idAttr('skin-market-pet-badge')}>
        <span class="skin-market-dot"></span>
        <span role="status" data-skin-el="status-text"${idAttr('skin-market-status-text')}>${tr('桌宠状态同步中…', 'Syncing companion state…')}</span>
      </div>
      <button hidden type="button" class="skin-market-action-btn" data-skin-el="retry-status">${tr('重试', 'Retry')}</button>
      <button hidden type="button" class="skin-market-action-btn" data-skin-el="recall-all"${idAttr('skin-market-recall-all')}>
        ${tr('收回全部', 'Recall all')}
      </button>
      <button hidden type="button" class="skin-market-action-btn" data-skin-el="summon-all"${idAttr('skin-market-summon-all')}>
        ${tr('召回桌宠', 'Bring pets back')}
      </button>
    </div>
  </div>

  ${materialPackControls(registry)}

  <div class="skin-market-tabs" role="tablist" aria-label="${tr('形象系列', 'Character series')}">
    ${packs.map((p, index) => `
      <button type="button" class="skin-market-tab-btn" id="${group}-tab-${index}" role="tab"
        aria-controls="${group}" aria-selected="${p.seriesId === currentPack.seriesId}" tabindex="${p.seriesId === currentPack.seriesId ? 0 : -1}"
        title="${escapeHtml(p.name)}" data-series="${escapeHtml(p.seriesId)}" data-active="${p.seriesId === currentPack.seriesId}">
        ${seriesBadgeSvg(p.seriesId)}${renderCleanTextBadge(p.badge)}
        <span>${escapeHtml(labels.get(p.seriesId) || p.name)}</span>
      </button>
    `).join('')}
  </div>

  <div class="skin-market-grid" data-skin-el="grid" id="${group}" role="tabpanel"
    aria-labelledby="${group}-tab-${packs.findIndex(pack => pack.seriesId === currentPack.seriesId)}">
    ${characters.map(c => {
      const targetAvatar = avatarIdForChar(c.id);
      const sel = getSelectionForChar(c.id, currentBot, currentPack, registry);
      const isCurrentAvatar = Boolean(currentBot && currentBotAvatar === targetAvatar && currentBotSkin === sel.skin && currentBotPalette === sel.palette);
      const activePalObj = (registry.PALETTES || []).find(p => p.id === sel.palette);
      const swatchColor = (activePalObj && activePalObj.hex) ? activePalObj.hex : safeColor(c.color);
      return `
      <div class="skin-card" data-char-id="${escapeHtml(c.id)}" data-color="${safeColor(c.color)}" data-skin="${escapeHtml(sel.skin)}" data-palette="${escapeHtml(sel.palette)}" data-current-avatar="${isCurrentAvatar ? 'true' : 'false'}">
        <button type="button" class="skin-card-stage" aria-label="${tr('预览音效', 'Preview sound')} · ${escapeHtml(c.name)}" data-skin="${escapeHtml(sel.skin)}" title="${tr('悬停互动 · 点击揉捏试听音效', 'Hover to interact · Click to squish & test audio')}">
          ${renderCharacterStage(c, currentPack, registry, charsApi, studioApi, sel)}
        </button>
        <div class="skin-card-info">
          <div class="skin-card-name">
            <span class="skin-card-dot" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${escapeHtml(swatchColor)};margin-right:2px;"></span>
            <span>${escapeHtml(c.name)}</span>
          </div>
          <p class="skin-card-motto">${escapeHtml(c.note || '')}</p>
        </div>
        <details class="skin-card-customize" name="${group}-customize">
          <summary aria-label="${tr('调整', 'Customize')} · ${escapeHtml(c.name)}">${tr('调整', 'Customize')}</summary>
        <div class="skin-card-controls">
          ${renderMaterialControls(c, currentPack, registry, sel)}
        </div>
        <div class="skin-card-actions">
          <button type="button" class="skin-card-btn skin-card-btn-summon" data-action="summon-pet" title="${tr('将此角色与所选材质召唤至桌面', 'Summon this pet with selected skin to desktop')}">
            ${tr('召唤', 'Summon')}
          </button>
          <button type="button" class="skin-card-btn skin-card-btn-primary" data-action="pin-primary" title="${tr('设为 1 号主桌宠', 'Set as Companion #1')}">
            ${tr('主桌宠', 'Pet #1')}
          </button>
          <button type="button" class="skin-card-btn" data-action="pin-secondary" title="${tr('设为 2 号伴侣桌宠', 'Set as Companion #2')}">
            ${tr('伴侣宠', 'Pet #2')}
          </button>
          <button type="button" class="skin-card-btn${isCurrentAvatar ? ' is-current-avatar' : ''}" data-action="apply-avatar" title="${tr('应用此形象、材质与颜色为当前 Bot 头像', 'Apply character, skin & color as Bot Avatar')}">
            ${isCurrentAvatar ? '✓ ' + tr('当前头像', 'Current') : tr('换头像', 'Avatar')}
          </button>
        </div>
        </details>
      </div>
    `;
    }).join('')}
  </div>

  <div class="skin-market-dev-box">
    <div class="skin-market-dev-info">
      ${tr('支持导入自定义 DSH 皮肤清单', 'Import custom DSH skins from a manifest')}
    </div>
    <div style="display:flex;align-items:center;gap:8px;">
      <input type="file" data-skin-el="dev-file-input"${idAttr('skin-dev-file-input')} accept=".json" style="display:none;" />
      <button type="button" class="skin-market-dev-upload-btn" data-skin-el="dev-upload-btn"${idAttr('skin-dev-upload-btn')}>
        ${tr('导入本地皮肤包', 'Import Skin Bundle')}
      </button>
    </div>
  </div>
</div>`;

    container.innerHTML = html;
    bindMaterialPackControls(container, registry);
    if (focusedPack) {
      const disclosure = container.querySelector('.skin-material-disclosure');
      if (disclosure) disclosure.open = true;
      const row = container.querySelector(`[data-material-pack-row="${focusedPack}"]`);
      const sameAction = row?.querySelector(`[data-material-pack-action="${actionFocus.dataset.materialPackAction}"]`);
      (sameAction || row?.querySelector('[data-material-pack-action]'))?.focus({ preventScroll: true });
    }

    // The same character may be open in both hosts. Restore the focused
    // control only in the host that had focus before the re-render.
    const cards = Array.from(container.querySelectorAll('.skin-card'));
    const expanded = cards.find(e => e.dataset.charId === openCard)?.querySelector('.skin-card-customize');
    if (expanded) expanded.open = true;
    const packsDisclosure = container.querySelector('.skin-material-disclosure');
    if (packsDisclosure) packsDisclosure.open = expandedPacks;
    if (focusedSeries) container.querySelector('.skin-market-tab-btn[aria-selected="true"]')?.focus({preventScroll:true});
    if (activeCard) {
      const card = cards.find(e => e.dataset.charId === activeCard);
      const next = Array.from(card?.querySelectorAll('summary,button') || []).find(e =>
        e.tagName === activeControl.tagName && ['action', 'skinMaterial', 'skinPalette'].every(key => e.dataset[key] === activeControl.dataset[key]));
      (next || container.querySelector('.skin-market-tab-btn[aria-selected="true"]'))?.focus({preventScroll:true});
    }
    for (const action of container.querySelectorAll('.skin-card-actions button:not([data-action="apply-avatar"])')) {
      if (!canPin) action.hidden = true;
    }
    container.querySelector('[data-skin-el="retry-status"]')?.addEventListener('click', () => readCompanionStatus(container));
    readCompanionStatus(container);
    if (bridge && !container._subscribedCompanion && typeof bridge.onDesktopCompanionChanged === 'function') {
      container._subscribedCompanion = true;
      bridge.onDesktopCompanionChanged(st => updateCompanionBadge(container, st));
    }

    // Attach Header Toolbar actions
    const recallBtn = container.querySelector('[data-skin-el="recall-all"]');
    if (recallBtn) {
      recallBtn.addEventListener('click', async () => {
        const activeBridge = companionBridge();
        if (!activeBridge) return;
        recallBtn.disabled = true;
        try {
          const status = typeof activeBridge.recallAllDesktopCompanions === 'function'
            ? await activeBridge.recallAllDesktopCompanions()
            : await activeBridge.setDesktopCompanion(false);
          if (status?.enabled !== false) throw new Error('COMPANION_RECALL_NOT_CONFIRMED');
          applyCompanionStatus(status);
          updateAllCompanionBadges(status);
          showToast(tr('已一键收回全部桌面桌宠，随时可重新召唤！', 'Recalled all desktop companions!'));
        } catch (_) {
          showToast(tr('收回桌宠失败，请重试', 'Could not recall companions; please try again'));
        } finally {
          recallBtn.disabled = false;
        }
      });
    }
    const summonBtn = container.querySelector('[data-skin-el="summon-all"]');
    if (summonBtn) {
      summonBtn.addEventListener('click', async () => {
        const activeBridge = companionBridge();
        if (!activeBridge || typeof activeBridge.setDesktopCompanion !== 'function') return;
        summonBtn.disabled = true;
        try {
          const status = await activeBridge.setDesktopCompanion(true);
          if (status?.enabled !== true) throw new Error('COMPANION_START_NOT_CONFIRMED');
          applyCompanionStatus(status);
          updateAllCompanionBadges(status);
          showToast(tr('已将全部已选桌宠召唤至桌面！', 'Summoned all pinned companions to desktop!'));
        } catch (_) {
          showToast(tr('召唤桌宠失败，请重试', 'Could not summon companions; please try again'));
        } finally {
          summonBtn.disabled = false;
        }
      });
    }

    const seriesTabs = Array.from(container.querySelectorAll('.skin-market-tab-btn'));
    seriesTabs.forEach((btn, index) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.active === 'true') return;
        activeSeriesId = btn.dataset.series;
        registry.setActiveSeries(activeSeriesId);
        renderMountedMarkets();
        container.querySelector('.skin-market-tab-btn[aria-selected="true"]')?.focus({preventScroll:true});
      });
      btn.addEventListener('keydown', event => {
        const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: seriesTabs.length - 1 }[event.key];
        if (typeof target !== 'number' || event.altKey || event.metaKey || event.ctrlKey) return;
        event.preventDefault();
        event.stopPropagation();
        seriesTabs[(target + seriesTabs.length) % seriesTabs.length].click();
        container.querySelector('.skin-market-tab-btn[aria-selected="true"]')?.scrollIntoView({block:'nearest',inline:'nearest'});
      });
    });
    container.querySelectorAll('.skin-card-customize,.skin-material-disclosure').forEach(detail => {
      detail.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !detail.open) return;
        event.stopPropagation();
        event.preventDefault();
        detail.open = false;
        detail.querySelector('summary')?.focus({preventScroll:true});
      });
    });

    function refreshCardDom(card, cObj) {
      const sel = getSelectionForChar(cObj.id, currentBot, currentPack, registry);
      const stage = card.querySelector('.skin-card-stage');
      if (stage) {
        stage.dataset.skin = sel.skin;
        stage.innerHTML = renderCharacterStage(cObj, currentPack, registry, charsApi, studioApi, sel);
      }
      card.dataset.skin = sel.skin;
      card.dataset.palette = sel.palette;
      const targetAvatar = avatarIdForChar(cObj.id);
      const isNowCurrent = Boolean(currentBot && currentBotAvatar === targetAvatar && currentBotSkin === sel.skin && currentBotPalette === sel.palette);
      card.dataset.currentAvatar = isNowCurrent ? 'true' : 'false';
      const applyBtn = card.querySelector('button[data-action="apply-avatar"]');
      if (applyBtn) {
        applyBtn.classList.toggle('is-current-avatar', isNowCurrent);
        applyBtn.textContent = isNowCurrent ? '✓ ' + tr('当前头像', 'Current') : tr('换头像', 'Avatar');
      }
      const activePalObj = (registry.PALETTES || []).find(p => p.id === sel.palette);
      const dotEl = card.querySelector('.skin-card-dot');
      if (dotEl) dotEl.style.background = (activePalObj && activePalObj.hex) ? activePalObj.hex : safeColor(cObj.color);
      card.querySelectorAll('.skin-card-mat-btn').forEach(b => {
        b.dataset.active = String(b.dataset.skinMaterial === sel.skin && !b.disabled);
        b.setAttribute('aria-pressed', b.dataset.active);
      });
      card.querySelectorAll('.skin-card-pal-dot').forEach(b => {
        b.dataset.active = String(b.dataset.skinPalette === sel.palette);
        b.setAttribute('aria-pressed', b.dataset.active);
      });
    }

    // Attach Live Playground Hover Gaze / 3D Parallax & Material/Palette & Card Actions
    const charById = new Map(characters.map(item => [item.id, item]));
    container.querySelectorAll('.skin-card').forEach(card => {
      const stage = card.querySelector('.skin-card-stage');
      const charId = card.dataset.charId;
      const cObj = charById.get(charId) || { id: charId, name: charId, color: card.dataset.color };

      card.addEventListener('pointermove', e => {
        if (root.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
        const rect = stage.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const nx = Math.max(-1, Math.min(1, (e.clientX - cx) / (rect.width / 2)));
        const ny = Math.max(-1, Math.min(1, (e.clientY - cy) / (rect.height / 2)));
        const svgEl = stage.querySelector('svg');
        if (svgEl) {
          svgEl.style.setProperty('--ob-look-x', (nx * 2.5) + 'px');
          svgEl.style.setProperty('--ob-look-y', (ny * 2.0) + 'px');
        }
        if (card.dataset.skin && card.dataset.skin !== 'vector') {
          stage.style.setProperty('--ob-tilt-x', (-ny * 10).toFixed(1) + 'deg');
          stage.style.setProperty('--ob-tilt-y', (nx * 10).toFixed(1) + 'deg');
        }
      });

      card.addEventListener('pointerleave', () => {
        const svgEl = stage.querySelector('svg');
        if (svgEl) {
          svgEl.style.removeProperty('--ob-look-x');
          svgEl.style.removeProperty('--ob-look-y');
        }
        stage.style.removeProperty('--ob-tilt-x');
        stage.style.removeProperty('--ob-tilt-y');
      });

      stage.addEventListener('click', () => {
        if (!root.matchMedia?.('(prefers-reduced-motion: reduce)').matches) stage.style.transform = 'scale(1.15, 0.88)';
        playSoundFor(charId, card.dataset.skin);
        setTimeout(() => { stage.style.transform = ''; }, 180);
      });

      // Material switch
      card.querySelectorAll('.skin-card-mat-btn').forEach(matBtn => {
        matBtn.addEventListener('click', e => {
          e.stopPropagation();
          const prev = getSelectionForChar(charId, currentBot, currentPack, registry);
          cardSelection.set(charId, { skin: matBtn.dataset.skinMaterial, palette: prev.palette });
          refreshCardDom(card, cObj);
        });
      });

      // Palette switch
      card.querySelectorAll('.skin-card-pal-dot').forEach(palBtn => {
        palBtn.addEventListener('click', e => {
          e.stopPropagation();
          const prev = getSelectionForChar(charId, currentBot, currentPack, registry);
          cardSelection.set(charId, { skin: prev.skin, palette: palBtn.dataset.skinPalette });
          refreshCardDom(card, cObj);
        });
      });

      // Actions
      card.querySelectorAll('button[data-action]').forEach(btn => {
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const action = btn.dataset.action;
          const palAvatar = avatarIdForChar(charId);
          const sel = getSelectionForChar(charId, currentBot, currentPack, registry);
          const petName = card.querySelector('.skin-card-name span:last-child')?.textContent || charId;

          if (action === 'apply-avatar') {
            if (typeof root.applyBotAvatarChoice === 'function') {
              const applied = root.applyBotAvatarChoice(palAvatar, { skin: sel.skin, palette: sel.palette });
              if (!applied) {
                showToast(tr('请先在侧栏选择一个 Bot 后再更换头像', 'Select a Bot first before changing its avatar'));
                return;
              }
              renderMountedMarkets();
              showToast(tr('已应用为当前 Bot 头像：', 'Applied as Bot Avatar: ') + petName);
              return;
            }
            const avatarPicker = doc.querySelector('#cfg-avatar, #set-avatar');
            if (!avatarPicker || !currentBot) {
              showToast(tr('暂时无法换头像，请检查当前 Bot', 'Could not change the avatar. Check the current Bot.'));
              return;
            }
            if (avatarPicker) {
              avatarPicker.value = palAvatar;
              avatarPicker.dispatchEvent(new Event('change', { bubbles: true }));
            }
            if (root.activeBot?.()?.avatar === palAvatar) {
              showToast(tr('已应用为当前 Bot 头像：', 'Applied as Bot Avatar: ') + petName);
            } else {
              showToast(tr('头像更改尚未确认', 'Avatar change has not been confirmed'));
            }
            return;
          }

          const bot = typeof root.activeBot === 'function' ? root.activeBot() : null;
          if (!bot || typeof bot.id !== 'string' || !bot.id) {
            showToast(tr('请在桌面版中选择一个 Bot 后再添加桌宠', 'Select a Bot in the desktop app before pinning a companion'));
            return;
          }

          const placements = { 'summon-pet': 'append', 'pin-primary': 'primary', 'pin-secondary': 'secondary' };
          const placement = placements[action];
          if (!placement) return;
          btn.disabled = true;
          try {
            const status = await pinCompanionForBot(bot.id, palAvatar, placement, { skin: sel.skin, palette: sel.palette });
            updateAllCompanionBadges(status);
            if (placement === 'primary') {
              showToast(tr('已设为主桌宠：', 'Set as Companion #1: ') + petName);
            } else if (placement === 'secondary') {
              showToast(tr('已设为伴侣桌宠：', 'Set as Companion #2: ') + petName);
            } else {
              showToast(tr('已将桌宠召唤至桌面：', 'Summoned pet to desktop: ') + petName);
            }
          } catch (_) {
            showToast(tr('桌宠添加失败，请重试', 'Could not pin the companion; please try again'));
          } finally {
            btn.disabled = false;
          }
        });
      });
    });

    // Developer upload button
    const fileInput = container.querySelector('[data-skin-el="dev-file-input"]');
    const uploadBtn = container.querySelector('[data-skin-el="dev-upload-btn"]');
    if (uploadBtn && fileInput) {
      uploadBtn.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = ev => {
          try {
            const text = ev.target.result;
            const json = JSON.parse(text);
            registry.registerCustomSkinPack(json);
            if (json && typeof json.seriesId === 'string') {
              activeSeriesId = json.seriesId;
              registry.setActiveSeries(activeSeriesId);
            }
            showToast(tr('已载入自定义 DSH 皮肤包：', 'Loaded custom DSH skin pack: ') + (json.name || json.id));
            renderMountedMarkets();
          } catch (err) {
            const msg = tr('皮肤包解析失败：', 'Failed to parse skin pack: ') + (err.message || String(err));
            const body = document.querySelector('#ob-skin-dialog .ob-skin-dialog-body') || document.querySelector('.skin-market-section');
            if (body) {
              const prev = body.querySelector('.skin-market-inline-error');
              if (prev) prev.remove();
              const banner = document.createElement('div');
              banner.className = 'skin-market-inline-error';
              banner.setAttribute('role', 'alert');
              const span = document.createElement('span');
              span.textContent = msg;
              const dismiss = document.createElement('button');
              dismiss.type = 'button';
              dismiss.className = 'skin-market-inline-error__dismiss';
              dismiss.textContent = tr('知道了', 'Dismiss');
              dismiss.addEventListener('click', () => banner.remove());
              banner.appendChild(span);
              banner.appendChild(dismiss);
              body.prepend(banner);
            } else {
              showToast(msg);
            }
          }
        };
        reader.readAsText(file);
      });
    }
  }

  function closeDialog(options) {
    if (!dialogDom || !dialogDom.overlay || dialogDom.overlay.hidden) return;
    dialogDom.overlay.hidden = true;
    dialogDom.overlay.setAttribute('aria-hidden', 'true');
    const cb = dialogOnClose;
    dialogOnClose = null;
    if (typeof cb === 'function') {
      try { cb(); } catch (_) {}
    }
    const restore = !(options && options.restoreFocus === false);
    const opener = dialogOpener;
    dialogOpener = null;
    if (restore && opener && typeof opener.focus === 'function' && (!doc.contains || doc.contains(opener))) {
      opener.focus();
    }
  }

  function ensureDialog() {
    if (dialogDom || !doc || !doc.body) return dialogDom;
    const overlay = doc.createElement('div');
    overlay.id = 'ob-skin-dialog';
    overlay.className = 'ob-skin-overlay';
    overlay.hidden = true;
    overlay.setAttribute('aria-hidden', 'true');

    const win = doc.createElement('div');
    win.className = 'ob-skin-window';
    win.setAttribute('role', 'dialog');
    win.setAttribute('aria-modal', 'true');
    win.setAttribute('aria-labelledby', 'ob-skin-dialog-title');

    const header = doc.createElement('div');
    header.className = 'ob-skin-dialog-header';
    const heading = doc.createElement('div');
    heading.className = 'ob-skin-dialog-heading';
    const title = doc.createElement('h2');
    title.id = 'ob-skin-dialog-title';
    title.className = 'ob-skin-dialog-title';
    const subtitle = doc.createElement('p');
    subtitle.className = 'ob-skin-dialog-subtitle';
    heading.appendChild(title);
    heading.appendChild(subtitle);

    const close = doc.createElement('button');
    close.type = 'button';
    close.id = 'ob-skin-dialog-close';
    close.className = 'ob-skin-dialog-close';
    header.appendChild(heading);
    header.appendChild(close);

    const body = doc.createElement('div');
    body.className = 'ob-skin-dialog-body';
    body._skinInDialog = true;

    win.appendChild(header);
    win.appendChild(body);
    overlay.appendChild(win);
    doc.body.appendChild(overlay);

    close.addEventListener('click', () => closeDialog());
    overlay.addEventListener('mousedown', event => {
      if (event.target === overlay) closeDialog();
    });
    dialogDom = { overlay, win, title, subtitle, close, body };
    return dialogDom;
  }

  function openDialog(options) {
    const opts = options || {};
    const dom = ensureDialog();
    if (!dom) return;
    dialogOpener = opts.opener || (doc && doc.activeElement) || null;
    dialogOnClose = typeof opts.onClose === 'function' ? opts.onClose : null;
    dom.title.textContent = tr('主题皮肤与桌宠工坊', 'Theme Skin & Mascot Market');
    dom.subtitle.textContent = tr('点按形象试听，展开「调整」更换头像或召唤桌宠。', 'Press a character for sound. Customize it to change the avatar or summon a pet.');
    dom.close.textContent = tr('关闭', 'Close');
    dom.close.setAttribute('aria-label', tr('关闭主题皮肤与桌宠工坊', 'Close Theme Skin & Mascot Market'));
    renderMarket(dom.body, { inDialog: true });
    dom.body.scrollTop = 0;
    dom.overlay.hidden = false;
    dom.overlay.setAttribute('aria-hidden', 'false');
    if (!dialogKeyHandler && doc) {
      dialogKeyHandler = event => {
        if (!dialogDom || dialogDom.overlay.hidden || event.defaultPrevented) return;
        if (event.key === 'Tab') {
          const focusable = Array.from(dialogDom.win.querySelectorAll('button:not(:disabled), summary, [tabindex="0"]'))
            .filter(el => el.tabIndex >= 0 && el.getClientRects().length && !el.closest('[hidden]'));
          const first = focusable[0], last = focusable[focusable.length - 1];
          if (first && (event.shiftKey ? doc.activeElement === first : doc.activeElement === last)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          }
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeDialog();
        }
      };
      doc.addEventListener('keydown', dialogKeyHandler);
    }
    setTimeout(() => { if (dom.close) dom.close.focus(); }, 0);
  }

  function autoMount() {
    if (!doc) return;
    const panel = doc.getElementById('set-panel-apps');
    if (!panel) return;
    let container = doc.getElementById('skin-market-mount-point');
    if (!container) {
      container = doc.createElement('div');
      container.id = 'skin-market-mount-point';
      container.dataset.appsGroup = 'plugins';
      const anchor = panel.querySelector('#algorithm-lab-section');
      if (anchor && anchor.parentNode === panel) {
        panel.insertBefore(container, anchor);
      } else {
        panel.appendChild(container);
      }
    } else if (!container.dataset.appsGroup) {
      container.dataset.appsGroup = 'plugins';
    }
    renderMarket(container);
    if (typeof window !== 'undefined' && window.OpenBotDialogs && typeof window.OpenBotDialogs.syncAppsCategory === 'function') {
      window.OpenBotDialogs.syncAppsCategory();
    }
  }

  if (typeof document !== 'undefined') {
    root.addEventListener?.('openbot-skin-materials-changed', () => {
      if (!materialOperations.size) renderMountedMarkets();
    });
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', autoMount);
    } else {
      setTimeout(autoMount, 100);
    }
  }

  return Object.freeze({
    mount: renderMarket,
    autoMount,
    open: openDialog,
    close: closeDialog,
    showToast,
    playSoundFor
  });
});
