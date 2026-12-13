import { createTransport } from './transport.js';
import { createStore } from './store.js';
import { avatarBridge } from './avatar-bridge.js';
import { renderMarkdownToFragment } from './markdown.js';
import { mountVaultRail } from '../views/vault-rail.js';
import { mountBotList } from '../views/bot-list.js';
import { mountChatView } from '../views/chat-view.js';
import { mountSpaceView } from '../views/space-view.js';
import { mountSettingsView } from '../views/settings-view.js';
import { mountMatrixView } from '../views/matrix-view.js';
import { mountWorkspacePanel } from '../views/workspace-panel.js';
import { mountL3SlotHost } from '../slot/slot-host.js';

function extractHashSecret() {
  try {
    const rawHash = (window.location.hash || '').replace(/^#/, '');
    if (!rawHash) return null;
    const params = new URLSearchParams(rawHash);
    const secret = params.get('secret');
    if (typeof secret === 'string' && /^[a-f0-9]{64}$/i.test(secret.trim())) {
      return secret.trim();
    }
  } catch (_) {}
  return null;
}

function scrubUrlLocation() {
  try {
    if (window.location.search || window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname || '/');
    }
  } catch (_) {}
}

function createStagePane(viewName) {
  const el = document.createElement('div');
  el.className = 'stage-pane';
  el.dataset.stageView = viewName;
  el.style.flex = '1 1 auto';
  el.style.minHeight = '0';
  el.style.display = 'flex';
  el.style.flexDirection = 'column';
  el.style.overflow = 'hidden';
  el.hidden = viewName !== 'chat';
  return el;
}

function getActiveBot(state) {
  if (state.activeBotDetail && state.activeBotDetail.id === state.activeBotId) {
    return state.activeBotDetail;
  }
  return state.bots.find((b) => b.id === state.activeBotId) || state.bots[0] || null;
}

function createTopbarController(container, { store, appShellEl }) {
  let menuOpen = false;
  let lastKey = '';

  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    render(store.getState());
  }

  function onDocClick(ev) {
    if (!menuOpen) return;
    if (!container.contains(ev.target)) {
      closeMenu();
    }
  }
  document.addEventListener('click', onDocClick);

  function render(state) {
    const bot = getActiveBot(state);
    const botName = bot?.name || 'Bot Studio';
    const botAvatar = bot?.avatar || 'pal-capsule';
    const botModel = bot?.model || bot?.harness || '';
    const running = Boolean(bot?.running || (bot && store.getActiveRunForBot(bot.id)));
    const key = [
      bot?.id || '',
      botName,
      botAvatar,
      botModel,
      running ? '1' : '0',
      state.activeView,
      state.rightPaneOpen ? '1' : '0',
      state.theme,
      menuOpen ? '1' : '0',
    ].join('|');

    if (key === lastKey) return;
    lastKey = key;

    container.textContent = '';

    // Left: mobile sidebar toggle + active bot identity
    const left = document.createElement('div');
    left.className = 'topbar__left';

    const sidebarBtn = document.createElement('button');
    sidebarBtn.type = 'button';
    sidebarBtn.className = 'icon-btn topbar__sidebar-toggle';
    sidebarBtn.setAttribute('aria-label', '切换机器人侧栏');
    sidebarBtn.textContent = '☰';
    sidebarBtn.addEventListener('click', () => {
      appShellEl.classList.toggle('is-sidebar-open');
    });
    left.appendChild(sidebarBtn);

    const botWrap = document.createElement('div');
    botWrap.className = 'topbar__bot';

    const avatarBtn = document.createElement('button');
    avatarBtn.type = 'button';
    avatarBtn.className = 'topbar__avatar-btn';
    avatarBtn.title = bot ? `${botName} · 打开 Bot 设置` : 'Bot Studio';
    avatarBtn.setAttribute('aria-label', `${botName} 头像`);
    avatarBtn.appendChild(
      avatarBridge.renderAvatarElement(botAvatar, {
        size: 'sm',
        name: botName,
        pose: running ? 'thinking' : 'idle',
      })
    );
    avatarBtn.addEventListener('click', () => {
      store.setTab('bot');
    });
    botWrap.appendChild(avatarBtn);

    const nameEl = document.createElement('span');
    nameEl.className = 'topbar__name';
    nameEl.textContent = botName;
    botWrap.appendChild(nameEl);

    if (botModel) {
      const modelEl = document.createElement('span');
      modelEl.className = 'topbar__model';
      modelEl.textContent = botModel;
      modelEl.title = botModel;
      botWrap.appendChild(modelEl);
    }

    if (running) {
      const dot = document.createElement('span');
      dot.className = 'status-dot status-dot--running';
      dot.title = '生成中';
      botWrap.appendChild(dot);
    }

    left.appendChild(botWrap);
    container.appendChild(left);

    // Center: Segmented view switcher (聊天 / 空间 / 矩阵)
    const center = document.createElement('div');
    center.className = 'topbar__center';
    const seg = document.createElement('div');
    seg.className = 'segmented';
    seg.setAttribute('role', 'tablist');
    seg.setAttribute('aria-label', '主视图切换');

    const views = [
      { id: 'chat', label: '聊天' },
      { id: 'space', label: '空间' },
      { id: 'matrix', label: '矩阵' },
    ];
    for (const v of views) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      btn.className = `segmented__item${state.activeView === v.id ? ' is-active' : ''}`;
      btn.dataset.view = v.id;
      btn.setAttribute('aria-selected', state.activeView === v.id ? 'true' : 'false');
      btn.textContent = v.label;
      btn.addEventListener('click', () => store.setView(v.id));
      seg.appendChild(btn);
    }
    center.appendChild(seg);
    container.appendChild(center);

    // Right: 工作区 toggle + ··· menu
    const right = document.createElement('div');
    right.className = 'topbar__right';

    const wsBtn = document.createElement('button');
    wsBtn.type = 'button';
    wsBtn.className = `btn-text${state.rightPaneOpen ? ' is-active' : ''}`;
    wsBtn.dataset.action = 'toggle-workspace';
    wsBtn.setAttribute('aria-pressed', state.rightPaneOpen ? 'true' : 'false');
    wsBtn.textContent = '工作区';
    wsBtn.addEventListener('click', () => store.toggleRightPane());
    right.appendChild(wsBtn);

    const menuWrap = document.createElement('div');
    menuWrap.className = 'topbar__menu-wrap';

    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = `icon-btn${menuOpen ? ' is-active' : ''}`;
    moreBtn.dataset.action = 'topbar-more';
    moreBtn.setAttribute('aria-label', '更多操作');
    moreBtn.setAttribute('aria-expanded', menuOpen ? 'true' : 'false');
    moreBtn.textContent = '···';
    moreBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      menuOpen = !menuOpen;
      render(store.getState());
    });
    menuWrap.appendChild(moreBtn);

    if (menuOpen) {
      const pop = document.createElement('div');
      pop.className = 'popover';
      pop.setAttribute('role', 'menu');

      const items = [
        { label: 'Bot 设置', action: () => store.setTab('bot') },
        { label: '任务面板', action: () => store.setTab('tasks') },
        { label: '技能中心', action: () => store.setTab('skills') },
        { label: '健康与桥接', action: () => store.setTab('health') },
        { label: '插件槽位', action: () => store.setTab('slot') },
        {
          label: state.theme === 'dark' ? '切换浅色主题' : '切换深色主题',
          action: () => store.setTheme(state.theme === 'dark' ? 'light' : 'dark'),
        },
        { label: '全局设置', action: () => store.openSettings('general') },
        { label: '刷新数据', action: () => store.refreshAll() },
      ];

      for (const item of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'popover__item';
        btn.setAttribute('role', 'menuitem');
        btn.textContent = item.label;
        btn.addEventListener('click', () => {
          closeMenu();
          item.action();
        });
        pop.appendChild(btn);
      }
      menuWrap.appendChild(pop);
    }

    right.appendChild(menuWrap);
    container.appendChild(right);
  }

  return {
    update: render,
    closeMenu,
    destroy() {
      document.removeEventListener('click', onDocClick);
    },
  };
}

function renderFencedBanner(el, state) {
  if (!el) return;
  const banner = state.fencedBanner;
  if (!banner || !banner.active) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = '';

  const copy = document.createElement('div');
  copy.className = 'fenced-banner__copy';
  const dot = document.createElement('span');
  dot.className = 'fenced-banner__dot';
  const text = document.createElement('span');
  text.textContent = banner.reason || '只读保护已启用（FENCED_READONLY）';
  copy.appendChild(dot);
  copy.appendChild(text);
  el.appendChild(copy);
}

function renderToasts(el, state) {
  if (!el) return;
  el.textContent = '';
  for (const t of state.toasts || []) {
    const card = document.createElement('div');
    card.className = `toast toast--${t.tone || 'info'}`;
    const dot = document.createElement('span');
    dot.className = 'toast__dot';
    const msg = document.createElement('span');
    msg.textContent = t.message;
    card.appendChild(dot);
    card.appendChild(msg);
    el.appendChild(card);
  }
}

async function bootstrap() {
  const initialHashSecret = extractHashSecret();
  scrubUrlLocation();

  const appShellEl = document.getElementById('app-shell');
  const fencedBannerEl = document.getElementById('fenced-banner');
  const vaultRailEl = document.getElementById('vault-rail');
  const botSidebarEl = document.getElementById('bot-sidebar');
  const topbarEl = document.getElementById('topbar');
  const mainStageEl = document.getElementById('main-stage');
  const rightPaneEl = document.getElementById('right-pane');
  const settingsOverlayEl = document.getElementById('settings-overlay');
  const toastRegionEl = document.getElementById('toast-region');

  const transport = createTransport();
  const store = createStore(transport);

  window.__BOTSTUDIO_WEB__ = { store, transport, avatarBridge };

  // Build persistent view panes inside #main-stage
  const chatPane = createStagePane('chat');
  const spacePane = createStagePane('space');
  const matrixPane = createStagePane('matrix');
  mainStageEl.textContent = '';
  mainStageEl.appendChild(chatPane);
  mainStageEl.appendChild(spacePane);
  mainStageEl.appendChild(matrixPane);

  // Mount views
  const topbar = createTopbarController(topbarEl, { store, appShellEl });
  const vaultRail = mountVaultRail(vaultRailEl, { store, avatarBridge });
  const botList = mountBotList(botSidebarEl, { store, avatarBridge });
  const chatView = mountChatView(chatPane, { store, avatarBridge, renderMarkdownToFragment });
  const spaceView = mountSpaceView(spacePane, { store, avatarBridge, renderMarkdownToFragment });
  const matrixView = mountMatrixView(matrixPane, { store, transport, avatarBridge });
  const settingsView = mountSettingsView(settingsOverlayEl, { store, transport });
  const workspacePanel = mountWorkspacePanel(rightPaneEl, {
    store,
    transport,
    avatarBridge,
    slotHostFactory: mountL3SlotHost,
  });

  function syncShell(state) {
    renderFencedBanner(fencedBannerEl, state);
    renderToasts(toastRegionEl, state);

    chatPane.hidden = state.activeView !== 'chat';
    spacePane.hidden = state.activeView !== 'space';
    matrixPane.hidden = state.activeView !== 'matrix';

    rightPaneEl.hidden = !state.rightPaneOpen;
    rightPaneEl.classList.toggle('is-closed', !state.rightPaneOpen);
    rightPaneEl.classList.toggle(
      'is-wide',
      state.activeTab === 'slot' || state.activeTab === 'tasks'
    );

    const wasSettingsHidden = settingsOverlayEl.hidden;
    settingsOverlayEl.hidden = !state.settingsOpen;

    topbar.update(state);
    vaultRail?.update?.(state);
    botList?.update?.(state);

    if (state.activeView === 'chat') chatView?.update?.(state);
    if (state.activeView === 'space') spaceView?.update?.(state);
    if (state.activeView === 'matrix') matrixView?.update?.(state);
    if (state.rightPaneOpen) workspacePanel?.update?.(state);
    if (state.settingsOpen) {
      settingsView?.update?.(state);
      if (wasSettingsHidden) {
        try {
          window.focus?.();
          const focusTarget =
            settingsOverlayEl.querySelector('button, input, [tabindex]') || settingsOverlayEl;
          if (focusTarget === settingsOverlayEl && !settingsOverlayEl.hasAttribute('tabindex')) {
            settingsOverlayEl.setAttribute('tabindex', '-1');
          }
          focusTarget.focus?.();
        } catch (_) {}
      }
    }
  }

  store.subscribe(syncShell);
  syncShell(store.getState());

  // Global keyboard shortcuts (⌘1..9, Escape, ⌘,, ⌘\)
  window.addEventListener('keydown', (ev) => {
    if (ev.isComposing) return;

    if (ev.key === 'Escape') {
      topbar.closeMenu();
      if (store.getState().settingsOpen) {
        ev.preventDefault();
        store.closeSettings();
        return;
      }
      if (appShellEl.classList.contains('is-sidebar-open')) {
        appShellEl.classList.remove('is-sidebar-open');
      }
      return;
    }

    const mod = ev.metaKey || ev.ctrlKey;
    if (!mod || ev.altKey) return;

    if (ev.key === ',') {
      ev.preventDefault();
      store.openSettings('general');
      return;
    }

    if (ev.key === '\\') {
      ev.preventDefault();
      store.toggleRightPane();
      return;
    }

    if (/^[1-9]$/.test(ev.key) && !ev.shiftKey) {
      const idx = Number(ev.key) - 1;
      const st = store.getState();
      if (st.vaults && st.vaults[idx]) {
        ev.preventDefault();
        const v = st.vaults[idx];
        store.setState({ activeVaultId: v.id || v.name || `vault_${idx}` });
        store.toast(`已切换资料库：${v.name || v.id}`, 'info', 2000);
      } else if (st.bots && st.bots[idx]) {
        ev.preventDefault();
        store.selectBot(st.bots[idx].id);
      }
    }
  });

  // Prime session (exchanging EdgeDeck #secret= fragment if present), open SINGLE multiplexed SSE, then hydrate
  async function initializeSession(hashSecret) {
    if (hashSecret) {
      await transport.bootstrapWithSecret(hashSecret);
    }
    await transport.getSession();
    transport.connectEvents();
    await store.refreshAll();
  }

  // Handle re-opening EdgeDeck pin on an already-loaded WKWebView (hash-only navigation)
  window.addEventListener('hashchange', () => {
    const nextSecret = extractHashSecret();
    if (!nextSecret) return;
    scrubUrlLocation();
    initializeSession(nextSecret).catch((err) => {
      store.toast(
        err?.message || '刷新会话失败，请在 EdgeDeck 侧栏重新点击「Bot Studio Web」',
        'error',
        6000
      );
    });
  });

  try {
    await initializeSession(initialHashSecret);
  } catch (err) {
    store.toast(
      err?.message || '初始化会话失败，请在 EdgeDeck 侧栏重新点击「Bot Studio Web」或通过启动链接打开',
      'error',
      6000
    );
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { bootstrap(); }, { once: true });
} else {
  bootstrap();
}
