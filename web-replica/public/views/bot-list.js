// Bot Studio Web Replica — 232px Bot Sidebar

function createSvgIcon(paths, size = 15) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

function buildAvatarNode(avatarBridge, bot, size = 32, sizeClass = 'bs-avatar--md') {
  const wrap = document.createElement('span');
  wrap.className = `bs-avatar ${sizeClass}`;
  const el = avatarBridge?.renderAvatarElement?.(bot?.avatar || bot?.id, {
    size,
    color: bot?.color,
    name: bot?.name,
    running: Boolean(bot?.running),
  });
  if (el instanceof Node) {
    wrap.appendChild(el);
  } else {
    wrap.style.background = bot?.color || 'var(--accent-soft, rgba(10,102,255,0.12))';
    wrap.style.color = 'var(--accent, #0a66ff)';
    wrap.style.fontWeight = '600';
    wrap.style.fontSize = '13px';
    wrap.textContent = String(bot?.name || 'B').trim().slice(0, 1).toUpperCase();
  }
  return wrap;
}

function isBotRunning(state, bot) {
  if (bot?.running) return true;
  const runs = state?.runs;
  if (runs instanceof Map) {
    for (const run of runs.values()) {
      if (run && run.botId === bot?.id && (run.status === 'running' || run.status === 'streaming')) {
        return true;
      }
    }
  }
  return false;
}

export function mountBotList(container, { store, avatarBridge } = {}) {
  if (!container) return { update() {}, destroy() {} };
  container.textContent = '';

  let searchQuery = '';
  let createOpen = false;
  let editingBotId = null;
  let isComposing = false;
  let busyCreate = false;

  // Header
  const header = document.createElement('div');
  header.className = 'sidebar__header';

  const title = document.createElement('h2');
  title.className = 'sidebar__title';
  title.textContent = '机器人';

  const newBtn = document.createElement('button');
  newBtn.type = 'button';
  newBtn.className = 'icon-btn sidebar__new-btn';
  newBtn.setAttribute('data-action', 'new-bot');
  newBtn.setAttribute('title', '新建机器人');
  newBtn.setAttribute('aria-label', '新建机器人');
  newBtn.appendChild(createSvgIcon(['M12 5v14', 'M5 12h14'], 15));

  header.append(title, newBtn);

  // Search box (persistent DOM node so focus is never lost on updates)
  const searchWrap = document.createElement('div');
  searchWrap.className = 'sidebar__search';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'input';
  searchInput.placeholder = '搜索机器人…';
  searchInput.setAttribute('aria-label', '搜索机器人');
  searchWrap.appendChild(searchInput);

  // Inline create bot form (on-demand, zero <details>/triangles)
  const createForm = document.createElement('form');
  createForm.className = 'sidebar__create-form';
  createForm.hidden = true;
  Object.assign(createForm.style, {
    margin: '0 10px 8px',
    padding: '10px',
    borderRadius: 'var(--radius-sm, 8px)',
    background: 'var(--bg-elevated, #ffffff)',
    border: '1px solid var(--border-hairline, rgba(15,23,42,0.08))',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  });

  const createHeading = document.createElement('div');
  createHeading.style.fontSize = 'var(--text-xs, 11px)';
  createHeading.style.fontWeight = '600';
  createHeading.style.color = 'var(--ink-secondary, #5b6472)';
  createHeading.textContent = '新建机器人';

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'input';
  nameInput.placeholder = '名称（1–20 字）';
  nameInput.maxLength = 20;
  nameInput.required = true;
  nameInput.setAttribute('aria-label', '新机器人名称');

  const modelInput = document.createElement('input');
  modelInput.type = 'text';
  modelInput.className = 'input';
  modelInput.placeholder = '模型（可选，留空沿用默认）';
  modelInput.setAttribute('aria-label', '模型名称');

  const formActions = document.createElement('div');
  formActions.style.display = 'flex';
  formActions.style.justifyContent = 'flex-end';
  formActions.style.gap = '6px';

  const cancelCreateBtn = document.createElement('button');
  cancelCreateBtn.type = 'button';
  cancelCreateBtn.className = 'btn-text';
  cancelCreateBtn.textContent = '取消';

  const submitCreateBtn = document.createElement('button');
  submitCreateBtn.type = 'submit';
  submitCreateBtn.className = 'btn-primary';
  submitCreateBtn.textContent = '创建';

  formActions.append(cancelCreateBtn, submitCreateBtn);
  createForm.append(createHeading, nameInput, modelInput, formActions);

  // Bot list region
  const listEl = document.createElement('div');
  listEl.className = 'sidebar__list';
  listEl.setAttribute('role', 'listbox');
  listEl.setAttribute('aria-label', '机器人列表');

  // Footer
  const footer = document.createElement('div');
  footer.className = 'sidebar__footer';

  const healthBtn = document.createElement('button');
  healthBtn.type = 'button';
  healthBtn.className = 'btn-text';
  healthBtn.setAttribute('data-action', 'open-health');
  healthBtn.style.minWidth = '0';
  healthBtn.style.padding = '5px 8px';

  const healthDot = document.createElement('span');
  healthDot.className = 'status-dot status-dot--ok';
  const healthLabel = document.createElement('span');
  healthLabel.style.overflow = 'hidden';
  healthLabel.style.textOverflow = 'ellipsis';
  healthLabel.textContent = '状态正常';
  healthBtn.append(healthDot, healthLabel);

  const footerSettingsBtn = document.createElement('button');
  footerSettingsBtn.type = 'button';
  footerSettingsBtn.className = 'btn-text';
  footerSettingsBtn.setAttribute('data-action', 'open-settings');
  footerSettingsBtn.textContent = '设置';

  footer.append(healthBtn, footerSettingsBtn);
  container.append(header, searchWrap, createForm, listEl, footer);

  function setCreateOpen(open) {
    createOpen = Boolean(open);
    createForm.hidden = !createOpen;
    newBtn.classList.toggle('is-active', createOpen);
    if (createOpen) {
      nameInput.value = '';
      modelInput.value = '';
      requestAnimationFrame(() => nameInput.focus());
    }
  }

  newBtn.addEventListener('click', () => {
    const readonly = Boolean(store?.getState?.().governorStatus?.readonly);
    if (readonly) {
      store?.toast?.('当前为只读保护模式，无法新建机器人', 'warning');
      return;
    }
    setCreateOpen(!createOpen);
  });

  cancelCreateBtn.addEventListener('click', () => setCreateOpen(false));

  createForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (busyCreate) return;
    const trimmed = nameInput.value.trim();
    if (!trimmed || trimmed.length > 20) {
      store?.toast?.('机器人名称需为 1–20 个字符', 'warning');
      nameInput.focus();
      return;
    }
    busyCreate = true;
    submitCreateBtn.disabled = true;
    try {
      const payload = { name: trimmed };
      const modelVal = modelInput.value.trim();
      if (modelVal) payload.model = modelVal;
      await store?.createBot?.(payload);
      setCreateOpen(false);
    } catch (err) {
      store?.toast?.(err?.message || '新建机器人失败', 'error');
    } finally {
      busyCreate = false;
      submitCreateBtn.disabled = false;
    }
  });

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value.trim().toLowerCase();
    renderList(store?.getState?.() || {});
  });

  healthBtn.addEventListener('click', () => {
    store?.toggleRightPane?.(true);
    store?.setTab?.('health');
  });

  footerSettingsBtn.addEventListener('click', () => {
    if (typeof store?.openSettings === 'function') {
      store.openSettings();
    } else {
      store?.setState?.({ settingsOpen: true });
    }
  });

  function renderList(state) {
    if (editingBotId) {
      // Preserve active inline rename session against background SSE ticks
      return;
    }
    const allBots = Array.isArray(state.bots) ? state.bots : [];
    const activeBotId = state.activeBotId;
    const readonly = Boolean(state.governorStatus?.readonly);
    const visibleBots = allBots.filter((bot) => {
      if (!bot || bot.hidden) return false;
      if (!searchQuery) return true;
      const hay = `${bot.name || ''} ${bot.model || ''} ${bot.persona || ''} ${(bot.tags || []).join(' ')}`.toLowerCase();
      return hay.includes(searchQuery);
    });

    listEl.textContent = '';

    if (visibleBots.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.style.padding = '20px 10px';
      empty.textContent = searchQuery ? '没有匹配的机器人' : '暂无机器人';
      listEl.appendChild(empty);
      return;
    }

    for (const bot of visibleBots) {
      const isActive = bot.id === activeBotId;
      const running = isBotRunning(state, bot);

      const rowWrap = document.createElement('div');
      rowWrap.className = 'bot-item-wrap';
      rowWrap.style.position = 'relative';
      rowWrap.style.display = 'flex';
      rowWrap.style.alignItems = 'center';

      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = `bot-item${isActive ? ' is-active' : ''}`;
      itemBtn.setAttribute('role', 'option');
      itemBtn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      itemBtn.setAttribute('data-bot-id', bot.id);

      const avatarWrap = buildAvatarNode(avatarBridge, bot, 32, 'bs-avatar--md');

      const meta = document.createElement('div');
      meta.className = 'bot-item__meta';

      const topRow = document.createElement('div');
      topRow.className = 'bot-item__row';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'bot-item__name';
      nameSpan.textContent = bot.name || '未命名 Bot';
      topRow.appendChild(nameSpan);

      if (bot.isPrimary) {
        const primaryBadge = document.createElement('span');
        primaryBadge.className = 'badge badge--accent';
        primaryBadge.style.padding = '1px 6px';
        primaryBadge.style.fontSize = '10px';
        primaryBadge.textContent = '主 Bot';
        topRow.appendChild(primaryBadge);
      }

      if (running) {
        const runDot = document.createElement('span');
        runDot.className = 'status-dot status-dot--running';
        runDot.setAttribute('title', '正在执行');
        runDot.setAttribute('aria-label', '正在执行');
        topRow.appendChild(runDot);
      }

      const sub = document.createElement('div');
      sub.className = 'bot-item__sub';
      sub.textContent = bot.model || bot.harness || bot.lastMessagePreview || '默认模型';

      meta.append(topRow, sub);
      itemBtn.append(avatarWrap, meta);

      itemBtn.addEventListener('click', () => {
        store?.selectBot?.(bot.id);
      });

      rowWrap.appendChild(itemBtn);

      if (!readonly) {
        const renameBtn = document.createElement('button');
        renameBtn.type = 'button';
        renameBtn.className = 'icon-btn bot-item__rename';
        renameBtn.setAttribute('aria-label', `重命名 ${bot.name || '机器人'}`);
        renameBtn.setAttribute('title', '重命名');
        Object.assign(renameBtn.style, {
          position: 'absolute',
          right: '6px',
          width: '24px',
          height: '24px',
          opacity: '0',
          transition: 'opacity var(--dur-fast, 140ms) var(--ease-out, ease)',
        });
        renameBtn.appendChild(createSvgIcon([
          'M12 20h9',
          'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z',
        ], 13));

        const showRename = () => { renameBtn.style.opacity = '1'; };
        const hideRename = () => {
          if (document.activeElement !== renameBtn) renameBtn.style.opacity = '0';
        };
        rowWrap.addEventListener('mouseenter', showRename);
        rowWrap.addEventListener('mouseleave', hideRename);
        renameBtn.addEventListener('focus', showRename);
        renameBtn.addEventListener('blur', hideRename);

        renameBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          startInlineRename(rowWrap, bot);
        });
        rowWrap.appendChild(renameBtn);
      }

      listEl.appendChild(rowWrap);
    }
  }

  function startInlineRename(rowWrap, bot) {
    editingBotId = bot.id;
    isComposing = false;
    rowWrap.textContent = '';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'input';
    input.value = bot.name || '';
    input.maxLength = 20;
    input.setAttribute('aria-label', '编辑机器人名称');
    input.style.margin = '4px 2px';

    let finished = false;
    async function commit() {
      if (finished) return;
      finished = true;
      const next = input.value.trim();
      editingBotId = null;
      if (next && next.length <= 20 && next !== bot.name) {
        try {
          await store?.renameBot?.(bot.id, next);
        } catch (err) {
          store?.toast?.(err?.message || '重命名失败', 'error');
        }
      }
      renderList(store?.getState?.() || {});
    }

    function cancel() {
      if (finished) return;
      finished = true;
      editingBotId = null;
      renderList(store?.getState?.() || {});
    }

    input.addEventListener('compositionstart', () => { isComposing = true; });
    input.addEventListener('compositionend', () => { isComposing = false; });
    input.addEventListener('keydown', (ev) => {
      if (ev.isComposing || isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter') {
        ev.preventDefault();
        commit();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        cancel();
      }
    });
    input.addEventListener('blur', () => commit());

    rowWrap.appendChild(input);
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }

  function updateFooter(state) {
    const gov = state.governorStatus || {};
    const readonly = Boolean(gov.readonly);
    const mode = gov.mode || '';
    newBtn.disabled = readonly;
    healthDot.className = 'status-dot';
    if (readonly) {
      healthDot.classList.add('status-dot--warn');
      healthLabel.textContent = '只读保护';
    } else if (mode === 'LIVE_BRIDGE_PROXY') {
      healthDot.classList.add('status-dot--ok');
      healthLabel.textContent = '桌面桥接';
    } else {
      healthDot.classList.add('status-dot--ok');
      const count = Array.isArray(state.bots) ? state.bots.length : 0;
      healthLabel.textContent = `${count} 个机器人`;
    }
  }

  function update() {
    const state = store?.getState?.() || {};
    renderList(state);
    updateFooter(state);
  }

  const unsub = store?.subscribe?.(update);
  update();

  return {
    update,
    destroy() {
      unsub?.();
      container.textContent = '';
    },
  };
}

export default mountBotList;
