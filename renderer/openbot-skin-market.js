/* OpenBot · Theme Skin & Mascot Market Controller.
 * Provides interactive Live Playground, multi-series character browsing,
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

  // Reuse the browser workbench's text/quoted-attribute escaping. The same
  // established fallback also keeps this module usable without that workbench.
  function escapeHtml(value) {
    if (root.OpenBotBrowser && typeof root.OpenBotBrowser.escapeHtml === 'function') {
      return root.OpenBotBrowser.escapeHtml(value);
    }
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }

  let activeSeriesId = 'cats';

  function playSoundFor(charId) {
    if (typeof window === 'undefined') return;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const now = ctx.currentTime;
      if (charId.includes('cat') || charId === 'opcat') {
        // Synthesize cute kitten meow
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
        // Synthesize friendly dog bark boop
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
        // Synthesize soft mochi boop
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

  function renderMarket(container) {
    if (!container || !doc) return;
    const registry = root.OpenBotSkinRegistry;
    const charsApi = root.OpenBotCharacters;
    if (!registry || !charsApi) return;

    const packs = registry.listSkinPacks();
    const currentPack = registry.getSkinPack(activeSeriesId) || packs[0];
    const charIds = currentPack.characters || [];
    const characters = charIds.map(id => charsApi.characters.find(c => c.id === id)).filter(Boolean);

    let html = `
<div class="skin-market-section" id="skin-market-root">
  <div class="skin-market-header">
    <div class="skin-market-title-area">
      <h3>
        <span>🎨 ${tr('主题皮肤与桌宠工坊', 'Theme Skin & Mascot Market')}</span>
        <span class="skin-market-badge-spec">DSH ${registry.SCHEMA_VERSION}</span>
      </h3>
      <p class="skin-market-desc">${tr('浏览角色系列，悬停预览动作，并为当前 Bot 添加桌宠。',
        'Browse character series, preview their motion, and pin a companion for the current Bot.')}</p>
    </div>
  </div>

  <div class="skin-market-tabs" role="tablist">
    ${packs.map(p => `
      <button type="button" class="skin-market-tab-btn" data-series="${escapeHtml(p.seriesId)}" data-active="${p.seriesId === currentPack.seriesId}">
        <span>${escapeHtml(p.badge || '🎨')}</span>
        <span>${escapeHtml(p.name)}</span>
      </button>
    `).join('')}
  </div>

  <div class="skin-market-grid" id="skin-market-grid">
    ${characters.map(c => `
      <div class="skin-card" data-char-id="${c.id}" data-color="${c.color || '#075BFF'}">
        <div class="skin-card-stage" title="${tr('点击揉捏试听微音效', 'Click to squish & test audio')}">
          ${charsApi.svg(c.id, { state: 'idle', size: 84 })}
        </div>
        <div class="skin-card-info">
          <div class="skin-card-name">
            <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${c.color || '#075BFF'};margin-right:2px;"></span>
            <span>${c.name}</span>
          </div>
          <p class="skin-card-motto">${c.note || ''}</p>
        </div>
        <div class="skin-card-actions">
          <button type="button" class="skin-card-btn skin-card-btn-primary" data-action="pin" title="${tr('为当前 Bot 添加桌宠', 'Pin a companion for the current Bot')}">
            ${tr('设为桌宠', 'Pin companion')}
          </button>
        </div>
      </div>
    `).join('')}
  </div>

  <div class="skin-market-dev-box">
    <div class="skin-market-dev-info">
      <strong>🛠️ ${tr('开发者扩展生态 (DSH Plugin)', 'Developer Ecosystem (DSH Plugin)')}</strong> · ${tr('支持导入符合 cordis 与 openbot.skin-pack/1 规范的自定义皮肤包', 'Supports importing custom skin packs conforming to openbot.skin-pack/1')}
    </div>
    <div style="display:flex;align-items:center;gap:8px;">
      <input type="file" id="skin-dev-file-input" accept=".json,.tgz" style="display:none;" />
      <button type="button" class="skin-market-dev-upload-btn" id="skin-dev-upload-btn">
        📦 ${tr('导入本地皮肤包', 'Import Skin Bundle')}
      </button>
    </div>
  </div>
</div>`;

    container.innerHTML = html;

    // Attach Tab switching
    container.querySelectorAll('.skin-market-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        activeSeriesId = btn.dataset.series;
        registry.setActiveSeries(activeSeriesId);
        renderMarket(container);
      });
    });

    // Attach Live Playground Hover Gaze & Click Squish on each card
    container.querySelectorAll('.skin-card').forEach(card => {
      const stage = card.querySelector('.skin-card-stage');
      const charId = card.dataset.charId;
      const svgEl = stage.querySelector('svg');

      card.addEventListener('pointermove', e => {
        if (!svgEl) return;
        const rect = stage.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const nx = Math.max(-1, Math.min(1, (e.clientX - cx) / (rect.width / 2)));
        const ny = Math.max(-1, Math.min(1, (e.clientY - cy) / (rect.height / 2)));
        svgEl.style.setProperty('--ob-look-x', (nx * 2.5) + 'px');
        svgEl.style.setProperty('--ob-look-y', (ny * 2.0) + 'px');
      });

      card.addEventListener('pointerleave', () => {
        if (!svgEl) return;
        svgEl.style.removeProperty('--ob-look-x');
        svgEl.style.removeProperty('--ob-look-y');
      });

      stage.addEventListener('click', () => {
        stage.style.transform = 'scale(1.15, 0.88)';
        playSoundFor(charId);
        setTimeout(() => { stage.style.transform = ''; }, 180);
      });

      // Actions
      card.querySelectorAll('button[data-action]').forEach(btn => {
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const action = btn.dataset.action;
          const palAvatar = 'pal-' + charId;

          if (action === 'pin') {
            const bot = typeof root.activeBot === 'function' ? root.activeBot() : null;
            const bridge = root.grokbot;
            if (!bot || typeof bot.id !== 'string' || !bot.id || !bridge || typeof bridge.setDesktopCompanionPinned !== 'function') {
              showToast(tr('请在桌面版中选择一个 Bot 后再添加桌宠', 'Select a Bot in the desktop app before pinning a companion'));
              return;
            }
            btn.disabled = true;
            try {
              const status = await bridge.setDesktopCompanionPinned({ botId: bot.id, avatar: palAvatar });
              if (!status || !status.enabled || !Array.isArray(status.pinnedBots) || !status.pinnedBots.some(pin => pin.botId === bot.id && pin.avatar === palAvatar)) {
                throw new Error('Companion was not pinned');
              }
              if (typeof root.applyDesktopCompanionStatus === 'function') root.applyDesktopCompanionStatus(status);
              showToast(tr('已添加桌宠：', 'Companion pinned: ') + card.querySelector('.skin-card-name span:last-child').textContent);
            } catch (_) {
              showToast(tr('桌宠添加失败，请重试', 'Could not pin the companion; please try again'));
            } finally {
              btn.disabled = false;
            }
          }
        });
      });
    });

    // Developer upload button
    const fileInput = container.querySelector('#skin-dev-file-input');
    const uploadBtn = container.querySelector('#skin-dev-upload-btn');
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
            showToast(tr('🎉 成功载入自定义 DSH 皮肤包：', '🎉 Loaded custom DSH skin pack: ') + (json.name || json.id));
            renderMarket(container);
          } catch (err) {
            alert(tr('皮肤包解析失败：', 'Failed to parse skin pack: ') + (err.message || String(err)));
          }
        };
        reader.readAsText(file);
      });
    }
  }

  function autoMount() {
    if (!doc) return;
    const panel = doc.getElementById('set-panel-apps');
    if (!panel) return;
    let container = doc.getElementById('skin-market-mount-point');
    if (!container) {
      container = doc.createElement('div');
      container.id = 'skin-market-mount-point';
      // Insert right after apps-intro or at top of set-panel-apps
      const intro = panel.querySelector('.apps-intro, .apps-grid');
      if (intro && intro.parentNode) {
        intro.parentNode.insertBefore(container, intro);
      } else {
        panel.prepend(container);
      }
    }
    renderMarket(container);
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', autoMount);
    } else {
      setTimeout(autoMount, 100);
    }
  }

  return Object.freeze({
    mount: renderMarket,
    autoMount,
    showToast,
    playSoundFor
  });
});
