/* OpenBot · Theme Skin & Mascot Market Controller.
 * Provides interactive Live Playground, multi-series character browsing,
 * one-click companion pinning, and DSH plugin upload support.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OpenBotSkinMarket = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const doc = typeof document !== 'undefined' ? document : null;
  const tr = (zh, en, params) => {
    const i18n = typeof window === 'object' && window.OpenBotI18n;
    return i18n && typeof i18n.t === 'function' ? i18n.t(zh, en, params) : zh;
  };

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
      } else if (charId === 'clawd' || charId.includes('spark') || charId.includes('gem') || charId.includes('saturn') || charId.includes('whale') || charId.includes('star')) {
        // Synthesize retro 8-bit cute pixel arpeggio for Clawd & AI companions
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'square';
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.setValueAtTime(659.25, now + 0.05);
        osc.frequency.setValueAtTime(783.99, now + 0.10);
        gain.gain.setValueAtTime(0.03, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.20);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(now); osc.stop(now + 0.20);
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

  function updateCompanionBadge(container, st) {
    if (!container || !st) return;
    const badge = container.querySelector('#skin-market-pet-badge');
    const textEl = container.querySelector('#skin-market-status-text');
    const dot = container.querySelector('.skin-market-dot');
    if (!badge || !textEl || !dot) return;
    const count = Array.isArray(st.pinnedBots) ? st.pinnedBots.length : (st.botId ? 1 : 0);
    if (st.enabled) {
      dot.classList.add('active');
      textEl.textContent = tr(`桌面在席：${count} 只桌宠`, `Active on desktop: ${count} pets`, { count });
    } else {
      dot.classList.remove('active');
      textEl.textContent = tr(`桌宠已收回（待命 ${count} 只）`, `Pets recalled (${count} on deck)`, { count });
    }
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
      <p class="skin-market-desc">${tr('每个系列均为统一的品牌 Logo、头像与活体桌面宠物；鼠标悬停即刻试玩，支持召唤多只群宠同屏互动，随时一键收回。',
        'Each series offers unified brand logos, avatars and desktop companions. Hover to test live gaze tracking. Supports multi-pet concurrency with one-click recall.')}</p>
    </div>
    <div class="skin-market-header-actions">
      <div class="skin-market-pet-badge" id="skin-market-pet-badge">
        <span class="skin-market-dot"></span>
        <span id="skin-market-status-text">${tr('桌宠状态同步中…', 'Syncing companion state…')}</span>
      </div>
      <button type="button" class="skin-market-action-btn danger" id="skin-market-recall-all" title="${tr('一键收回全部桌面桌宠，随时可一键唤回', 'Recall all pets from desktop')}">
        🧹 ${tr('一键收回全部', 'Recall All')}
      </button>
      <button type="button" class="skin-market-action-btn primary" id="skin-market-summon-all" title="${tr('唤回所有已选桌宠至桌面', 'Summon all pinned pets to desktop')}">
        🐾 ${tr('召唤已选桌宠', 'Summon Pinned')}
      </button>
    </div>
  </div>

  <div class="skin-market-tabs" role="tablist">
    ${packs.map(p => `
      <button type="button" class="skin-market-tab-btn" data-series="${p.seriesId}" data-active="${p.seriesId === currentPack.seriesId}">
        <span>${p.badge || '🎨'}</span>
        <span>${p.name}</span>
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
          <button type="button" class="skin-card-btn skin-card-btn-summon" data-action="summon-pet" title="${tr('将此角色召唤至桌面（支持多只群宠同屏）', 'Summon this pet to desktop')}">
            🐾 ${tr('召唤', 'Summon')}
          </button>
          <button type="button" class="skin-card-btn skin-card-btn-primary" data-action="pin-primary" title="${tr('设为 1 号主桌宠', 'Set as Companion #1')}">
            ${tr('主桌宠', 'Pet #1')}
          </button>
          <button type="button" class="skin-card-btn" data-action="pin-secondary" title="${tr('设为 2 号伴侣桌宠', 'Set as Companion #2')}">
            ${tr('伴侣宠', 'Pet #2')}
          </button>
          <button type="button" class="skin-card-btn" data-action="apply-avatar" title="${tr('设为当前 Bot 头像', 'Set as Bot Avatar')}">
            ${tr('换头像', 'Avatar')}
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

    // Fetch and bind companion state
    if (typeof window !== 'undefined' && window.openbot) {
      if (typeof window.openbot.desktopCompanionStatus === 'function') {
        window.openbot.desktopCompanionStatus().then(st => updateCompanionBadge(container, st)).catch(() => {});
      }
      if (!container._subscribedCompanion && typeof window.openbot.onDesktopCompanionChanged === 'function') {
        container._subscribedCompanion = true;
        window.openbot.onDesktopCompanionChanged(st => updateCompanionBadge(container, st));
      }
    }

    // Attach Header Toolbar actions
    const recallBtn = container.querySelector('#skin-market-recall-all');
    if (recallBtn) {
      recallBtn.addEventListener('click', () => {
        if (typeof window !== 'undefined' && window.openbot) {
          if (typeof window.openbot.recallAllDesktopCompanions === 'function') {
            window.openbot.recallAllDesktopCompanions();
          } else if (typeof window.openbot.setDesktopCompanion === 'function') {
            window.openbot.setDesktopCompanion(false);
          }
          showToast(tr('🧹 已一键收回全部桌面桌宠，随时可重新召唤！', '🧹 Recalled all desktop companions!'));
        }
      });
    }
    const summonBtn = container.querySelector('#skin-market-summon-all');
    if (summonBtn) {
      summonBtn.addEventListener('click', () => {
        if (typeof window !== 'undefined' && window.openbot && typeof window.openbot.setDesktopCompanion === 'function') {
          window.openbot.setDesktopCompanion(true);
          showToast(tr('🐾 已将全部已选桌宠召唤至桌面！', '🐾 Summoned all pinned companions to desktop!'));
        }
      });
    }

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
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const action = btn.dataset.action;
          const palAvatar = 'pal-' + charId;

          if (action === 'summon-pet') {
            if (typeof window !== 'undefined' && window.openbot) {
              if (typeof window.openbot.setDesktopCompanionPinned === 'function') {
                window.openbot.setDesktopCompanionPinned({ avatar: palAvatar, action: 'pin' });
              } else if (typeof window.openbot.setDesktopCompanion === 'function') {
                window.openbot.setDesktopCompanion(true, { avatar: palAvatar, action: 'pin' });
              }
              showToast(tr('🐾 已将桌宠召唤至桌面：', '🐾 Summoned pet to desktop: ') + card.querySelector('.skin-card-name span:last-child').textContent);
            }
          } else if (action === 'pin-primary') {
            if (typeof window !== 'undefined' && window.openbot && typeof window.openbot.setDesktopCompanionPinned === 'function') {
              window.openbot.setDesktopCompanionPinned({ avatar: palAvatar });
              showToast(tr('已设为 1 号主桌宠：', 'Set as Companion #1: ') + card.querySelector('.skin-card-name span:last-child').textContent);
            }
          } else if (action === 'pin-secondary') {
            if (typeof window !== 'undefined' && window.openbot && typeof window.openbot.setDesktopCompanionPinned === 'function') {
              window.openbot.setDesktopCompanionPinned({ secondaryAvatar: palAvatar, dual: true });
              showToast(tr('已设为 2 号伴侣桌宠：', 'Set as Companion #2: ') + card.querySelector('.skin-card-name span:last-child').textContent);
            }
          } else if (action === 'apply-avatar') {
            const avatarPicker = doc.querySelector('#cfg-avatar, #set-avatar');
            if (avatarPicker) {
              avatarPicker.value = palAvatar;
              avatarPicker.dispatchEvent(new Event('change', { bubbles: true }));
            }
            showToast(tr('已应用为当前 Bot 头像：', 'Applied as Bot Avatar: ') + card.querySelector('.skin-card-name span:last-child').textContent);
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
