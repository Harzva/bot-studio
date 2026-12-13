// Bot Studio Web Replica — Leftmost 52px Vault Icon Rail

function createSvgIcon(paths, size = 17) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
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

function createSunIcon() {
  return createSvgIcon([
    'M12 4v2',
    'M12 18v2',
    'M4.93 4.93l1.41 1.41',
    'M17.66 17.66l1.41 1.41',
    'M2 12h2',
    'M20 12h2',
    'M6.34 17.66l-1.41 1.41',
    'M19.07 4.93l-1.41 1.41',
    'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8',
  ]);
}

function createMoonIcon() {
  return createSvgIcon([
    'M20.5 14.2A8.5 8.5 0 1 1 9.8 3.5a6.8 6.8 0 0 0 10.7 10.7z',
  ]);
}

function createSettingsIcon() {
  return createSvgIcon([
    'M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6',
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33a1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.39 1.26 1 1.51H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  ]);
}

function createFallbackBrandSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '26');
  svg.setAttribute('height', '18');
  svg.setAttribute('viewBox', '0 0 36 24');
  svg.setAttribute('aria-hidden', 'true');
  const rect = document.createElementNS(ns, 'rect');
  rect.setAttribute('x', '1');
  rect.setAttribute('y', '2');
  rect.setAttribute('width', '34');
  rect.setAttribute('height', '20');
  rect.setAttribute('rx', '6');
  rect.setAttribute('fill', 'var(--accent, #0a66ff)');
  const text = document.createElementNS(ns, 'text');
  text.setAttribute('x', '18');
  text.setAttribute('y', '16');
  text.setAttribute('text-anchor', 'middle');
  text.setAttribute('fill', '#ffffff');
  text.setAttribute('font-size', '11');
  text.setAttribute('font-weight', '700');
  text.textContent = 'OB';
  svg.append(rect, text);
  return svg;
}

function getVaultInitial(vault, index) {
  const label = String(vault?.name || vault?.label || vault?.id || `V${index + 1}`).trim();
  if (!label) return String(index + 1);
  return label.slice(0, 1).toUpperCase();
}

export function mountVaultRail(container, { store, avatarBridge } = {}) {
  if (!container) return { update() {}, destroy() {} };
  container.textContent = '';

  const brandBtn = document.createElement('button');
  brandBtn.type = 'button';
  brandBtn.className = 'vault-rail__brand';
  brandBtn.setAttribute('data-action', 'brand-home');
  brandBtn.setAttribute('title', 'Bot Studio · 返回聊天');
  brandBtn.setAttribute('aria-label', 'Bot Studio · 返回聊天');
  const brandNode = avatarBridge?.renderBrandLogo?.({ size: 26 });
  if (brandNode instanceof Node) {
    brandBtn.appendChild(brandNode);
  } else {
    brandBtn.appendChild(createFallbackBrandSvg());
  }

  const vaultList = document.createElement('div');
  vaultList.className = 'vault-rail__list';
  vaultList.setAttribute('role', 'navigation');
  vaultList.setAttribute('aria-label', '资料库列表');

  const footer = document.createElement('div');
  footer.className = 'vault-rail__footer';

  const themeBtn = document.createElement('button');
  themeBtn.type = 'button';
  themeBtn.className = 'vault-rail__action';
  themeBtn.setAttribute('data-action', 'toggle-theme');

  const settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'vault-rail__action';
  settingsBtn.setAttribute('data-action', 'open-settings');
  settingsBtn.setAttribute('title', '设置 (⌘,)');
  settingsBtn.setAttribute('aria-label', '打开设置');
  settingsBtn.appendChild(createSettingsIcon());

  footer.append(themeBtn, settingsBtn);
  container.append(brandBtn, vaultList, footer);

  // Floating tooltip element positioned outside overflow-y rail
  const tooltip = document.createElement('div');
  tooltip.className = 'vault-rail__tooltip';
  tooltip.setAttribute('role', 'tooltip');
  tooltip.hidden = true;
  Object.assign(tooltip.style, {
    position: 'fixed',
    zIndex: '120',
    pointerEvents: 'none',
    padding: '5px 9px',
    borderRadius: '8px',
    background: 'var(--bg-elevated, #ffffff)',
    color: 'var(--ink-primary, #111827)',
    border: '1px solid var(--border-hairline, rgba(15,23,42,0.08))',
    boxShadow: 'var(--shadow-md, 0 6px 20px rgba(15,23,42,0.12))',
    fontSize: '12px',
    whiteSpace: 'nowrap',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  });
  document.body.appendChild(tooltip);

  function showTooltip(anchor, label, shortcut) {
    tooltip.textContent = '';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = label;
    tooltip.appendChild(titleSpan);
    if (shortcut) {
      const kbd = document.createElement('span');
      kbd.textContent = shortcut;
      kbd.style.color = 'var(--ink-muted, #8b94a3)';
      kbd.style.fontSize = '11px';
      tooltip.appendChild(kbd);
    }
    const rect = anchor.getBoundingClientRect();
    tooltip.style.left = `${Math.round(rect.right + 8)}px`;
    tooltip.style.top = `${Math.round(rect.top + rect.height / 2)}px`;
    tooltip.style.transform = 'translateY(-50%)';
    tooltip.hidden = false;
  }

  function hideTooltip() {
    tooltip.hidden = true;
  }

  function bindTooltip(el, getInfo) {
    el.addEventListener('mouseenter', () => {
      const info = getInfo();
      showTooltip(el, info.label, info.shortcut);
    });
    el.addEventListener('focus', () => {
      const info = getInfo();
      showTooltip(el, info.label, info.shortcut);
    });
    el.addEventListener('mouseleave', hideTooltip);
    el.addEventListener('blur', hideTooltip);
  }

  bindTooltip(brandBtn, () => ({ label: 'Bot Studio', shortcut: '聊天' }));
  bindTooltip(themeBtn, () => {
    const theme = store?.getState?.().theme === 'dark' ? 'dark' : 'light';
    return { label: theme === 'dark' ? '切换到浅色模式' : '切换到深色模式', shortcut: '' };
  });
  bindTooltip(settingsBtn, () => ({ label: '设置', shortcut: '⌘,' }));

  brandBtn.addEventListener('click', () => {
    hideTooltip();
    store?.closeSettings?.();
    store?.setView?.('chat');
  });

  themeBtn.addEventListener('click', () => {
    hideTooltip();
    const cur = store?.getState?.().theme === 'dark' ? 'dark' : 'light';
    store?.setTheme?.(cur === 'dark' ? 'light' : 'dark');
  });

  settingsBtn.addEventListener('click', () => {
    hideTooltip();
    const open = Boolean(store?.getState?.().settingsOpen);
    if (open) {
      store?.closeSettings?.();
    } else if (typeof store?.openSettings === 'function') {
      store.openSettings();
    } else {
      store?.setState?.({ settingsOpen: true });
    }
  });

  let lastVaultSig = '';
  let lastTheme = '';
  let lastSettingsOpen = null;

  function renderVaults(state) {
    const rawVaults = Array.isArray(state.vaults) && state.vaults.length > 0
      ? state.vaults
      : [{ id: 'default', name: '当前资料库', active: true }];
    const activeId = state.activeVaultId
      || rawVaults.find((v) => v.active || v.isCurrent || v.current)?.id
      || rawVaults[0]?.id;

    const sig = JSON.stringify(rawVaults.map((v) => [v.id, v.name || v.label, v.id === activeId]));
    if (sig === lastVaultSig) return;
    lastVaultSig = sig;
    vaultList.textContent = '';

    rawVaults.forEach((vault, idx) => {
      const id = String(vault.id || `vault-${idx}`);
      const label = String(vault.name || vault.label || id);
      const shortcut = idx < 9 ? `⌘${idx + 1}` : '';
      const isActive = id === activeId;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `vault-rail__item${isActive ? ' is-active' : ''}`;
      btn.setAttribute('data-vault-id', id);
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      btn.setAttribute('title', shortcut ? `${label} (${shortcut})` : label);
      btn.setAttribute('aria-label', shortcut ? `${label}，快捷键 ${shortcut}` : label);
      btn.textContent = getVaultInitial(vault, idx);

      bindTooltip(btn, () => ({ label, shortcut }));
      btn.addEventListener('click', () => {
        hideTooltip();
        if (typeof store?.selectVault === 'function') {
          store.selectVault(id);
        } else {
          store?.setState?.({ activeVaultId: id });
          store?.toast?.(`已切换资料库：${label}`, 'info');
        }
      });

      vaultList.appendChild(btn);
    });
  }

  function update() {
    const state = store?.getState?.() || {};
    renderVaults(state);

    const theme = state.theme === 'dark' ? 'dark' : 'light';
    if (theme !== lastTheme) {
      lastTheme = theme;
      themeBtn.textContent = '';
      themeBtn.appendChild(theme === 'dark' ? createSunIcon() : createMoonIcon());
      const label = theme === 'dark' ? '切换到浅色主题' : '切换到深色主题';
      themeBtn.setAttribute('title', label);
      themeBtn.setAttribute('aria-label', label);
      themeBtn.setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
    }

    const settingsOpen = Boolean(state.settingsOpen);
    if (settingsOpen !== lastSettingsOpen) {
      lastSettingsOpen = settingsOpen;
      settingsBtn.classList.toggle('is-active', settingsOpen);
      settingsBtn.setAttribute('aria-pressed', settingsOpen ? 'true' : 'false');
    }
  }

  const unsub = store?.subscribe?.(update);
  update();

  return {
    update,
    destroy() {
      unsub?.();
      hideTooltip();
      tooltip.remove();
      container.textContent = '';
    },
  };
}

export default mountVaultRail;
