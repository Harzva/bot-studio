const STYLE_ID = 'bs-settings-view-style';

const CATEGORIES = [
  { id: 'general', label: '常规', keys: '常规 主题 浅色 深色 进度 工具 详情 theme progress tool' },
  { id: 'appearance', label: '外观与皮肤', keys: '外观 皮肤 经典 极简 紧凑 终端 skin studio kimi rail terminal' },
  { id: 'models', label: '模型接入', keys: '模型 接入 配置 密钥 profile model baseurl apikey' },
  { id: 'data', label: '数据与资料库', keys: '数据 资料库 只读 围栏 指纹 governor vault readonly profilehash' },
  { id: 'launcher', label: '启动器与热更新', keys: '启动器 热更新 命令行 cli command cas pack botstudio-web' },
  { id: 'control-plane', label: '控制平面与回执', keys: '控制平面 回执 无头 ag-set cli mcp receipt bridge 审批 审计 bot create' },
];

const SKINS = [
  { id: 'studio', name: '经典', desc: '均衡留白与柔和层次，贴近桌面端默认体验', swatches: ['#ffffff', '#f5f6f8', '#2563eb'] },
  { id: 'kimi', name: '极简', desc: '低干扰纯白画布，突出长文阅读与对话焦点', swatches: ['#ffffff', '#fafafa', '#111827'] },
  { id: 'rail', name: '紧凑', desc: '高信息密度窄间距，适合多任务并行切换', swatches: ['#f8fafc', '#e2e8f0', '#0ea5e9'] },
  { id: 'terminal', name: '终端', desc: '等宽节奏与高对比指示，面向工程排障场景', swatches: ['#0f172a', '#1e293b', '#22c55e'] },
];

const LAUNCHER_REFS = [
  { title: '命令行启动（DSH 风格）', desc: '启动本地 Web 服务并输出访问地址', cmd: 'botstudio-web start --port 3120' },
  { title: '查看运行状态与围栏', desc: '核验 DataGovernor 模式、端口与只读状态', cmd: 'botstudio-web status' },
  { title: '双击快速启动脚本', desc: 'Finder 双击拉起服务并打开浏览器', cmd: './BotStudio-Web.command' },
];

const CONTROL_PLANE_REFS = [
  { title: '列出无头控制平面能力与双层分级', desc: '查看 read-only / owner-direct / desktop-confirm 策略清单', cmd: 'botstudio settings describe --json' },
  { title: '查询持久化加密回执账本', desc: '检索最近变更记录、修订号与 SHA-256 摘要', cmd: 'botstudio settings receipts --limit 20 --json' },
  { title: '无头按包创建并配置机器人', desc: '通过 AG-Set 策略网关创建 Bot 并返回 setrcpt_* 回执', cmd: 'botstudio bot create --from-package <package.json> --json' },
];

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = [
    '.bs-set-head{flex:0 0 auto;height:52px;padding:0 16px 0 20px;border-bottom:1px solid var(--border-hairline);display:flex;align-items:center;justify-content:space-between;gap:12px}',
    '.bs-set-head__title{font-size:var(--text-md);font-weight:600;margin:0;color:var(--ink-primary)}',
    '.bs-set-body{flex:1 1 auto;min-height:0;display:flex;overflow:hidden}',
    '.bs-set-nav{flex:0 0 224px;width:224px;border-right:1px solid var(--border-hairline);background:var(--bg-sidebar);padding:12px;display:flex;flex-direction:column;gap:10px;overflow-y:auto}',
    '.bs-set-nav__list{display:flex;flex-direction:column;gap:2px}',
    '.bs-set-nav__btn{width:100%;border:0;background:transparent;color:var(--ink-secondary);font-size:var(--text-sm);font-weight:500;text-align:left;padding:8px 10px;border-radius:var(--radius-sm);cursor:pointer;transition:background var(--dur-fast) var(--ease-out),color var(--dur-fast) var(--ease-out)}',
    '.bs-set-nav__btn:hover{background:var(--bg-surface-hover);color:var(--ink-primary)}',
    '.bs-set-nav__btn.is-active{background:var(--accent-soft);color:var(--accent)}',
    '.bs-set-main{flex:1 1 auto;min-width:0;overflow-y:auto;padding:24px 28px 40px}',
    '.bs-set-panel{width:100%;max-width:780px;margin:0 auto}',
    '.bs-set-panel__title{font-size:var(--text-lg,18px);font-weight:600;margin:0 0 4px;color:var(--ink-primary)}',
    '.bs-set-panel__sub{font-size:var(--text-sm);color:var(--ink-secondary);margin:0 0 18px}',
    '.bs-set-inline{display:flex;align-items:center;gap:6px;flex-shrink:0}',
    '.bs-switch{position:relative;display:inline-flex;align-items:center;cursor:pointer;flex:0 0 auto}',
    '.bs-switch input{position:absolute;opacity:0;width:36px;height:20px;margin:0;cursor:pointer}',
    '.bs-switch__track{width:36px;height:20px;border-radius:999px;background:var(--border-input);transition:background var(--dur-fast) var(--ease-out);position:relative}',
    '.bs-switch__track::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.22);transition:transform var(--dur-fast) var(--ease-out)}',
    '.bs-switch input:checked+.bs-switch__track{background:var(--accent)}',
    '.bs-switch input:checked+.bs-switch__track::after{transform:translateX(16px)}',
    '.bs-switch input:focus-visible+.bs-switch__track{outline:2px solid var(--accent);outline-offset:2px}',
    '.bs-skin-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:8px}',
    '.bs-skin-card{border:1px solid var(--border-hairline);background:var(--bg-elevated);border-radius:var(--radius-md);padding:14px;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:8px;transition:border-color var(--dur-fast) var(--ease-out),box-shadow var(--dur-fast) var(--ease-out)}',
    '.bs-skin-card:hover{border-color:var(--border-input)}',
    '.bs-skin-card.is-active{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}',
    '.bs-skin-card__bar{display:flex;gap:6px;align-items:center}',
    '.bs-skin-card__swatch{width:18px;height:10px;border-radius:3px;border:1px solid var(--border-hairline)}',
    '.bs-skin-card__head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
    '.bs-skin-card__name{font-size:var(--text-base);font-weight:600;color:var(--ink-primary)}',
    '.bs-skin-card__desc{font-size:var(--text-xs);color:var(--ink-secondary);line-height:1.45}',
    '.bs-mono{font-family:var(--font-mono);font-size:var(--text-xs);color:var(--ink-secondary);word-break:break-all}',
    '.bs-code-inline{font-family:var(--font-mono);font-size:var(--text-xs);background:var(--bg-code);color:var(--ink-primary);padding:4px 8px;border-radius:var(--radius-xs);border:1px solid var(--border-hairline);max-width:100%;overflow-x:auto;white-space:nowrap}',
    '.bs-cp-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:0 0 18px}',
    '.bs-cp-stat{border:1px solid var(--border-hairline);background:var(--bg-elevated);border-radius:var(--radius-md);padding:12px 14px;display:flex;flex-direction:column;gap:4px;min-width:0}',
    '.bs-cp-stat__label{font-size:var(--text-xs);color:var(--ink-secondary);display:flex;align-items:center;justify-content:space-between;gap:6px}',
    '.bs-cp-stat__value{font-size:var(--text-md);font-weight:600;color:var(--ink-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.bs-cp-stat__sub{font-size:var(--text-xs);color:var(--ink-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.bs-cp-headbar{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:4px}',
    '.bs-rcpt-list{display:flex;flex-direction:column;gap:8px;margin-top:6px}',
    '.bs-rcpt-item{border:1px solid var(--border-hairline);background:var(--bg-elevated);border-radius:var(--radius-md);padding:12px 14px;display:flex;flex-direction:column;gap:6px;min-width:0}',
    '.bs-rcpt-item__top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
    '.bs-rcpt-item__title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;font-size:var(--text-sm);font-weight:600;color:var(--ink-primary)}',
    '.bs-rcpt-item__meta{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-family:var(--font-mono);font-size:var(--text-xs);color:var(--ink-secondary)}',
    '.bs-rcpt-item__hash{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;word-break:break-all}',
    '.bs-tier-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}',
    '@media (max-width:700px){.bs-set-body{flex-direction:column}.bs-set-nav{width:100%;flex:0 0 auto;border-right:0;border-bottom:1px solid var(--border-hairline);max-height:168px}.bs-set-nav__list{flex-direction:row;flex-wrap:wrap}.bs-set-nav__btn{width:auto;padding:6px 10px}.bs-set-main{padding:16px}.bs-skin-grid{grid-template-columns:1fr}.bs-cp-grid{grid-template-columns:1fr}}',
  ].join('');
  document.head.appendChild(s);
}

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function createRow(title, desc, rightNode) {
  const row = el('div', 'setting-row');
  const info = el('div', 'setting-row__info');
  info.appendChild(el('div', 'setting-row__title', title));
  if (desc) info.appendChild(typeof desc === 'string' ? el('div', 'setting-row__desc', desc) : desc);
  row.appendChild(info);
  if (rightNode) row.appendChild(rightNode);
  return row;
}

function createSwitch(label, checked, onChange) {
  const wrap = el('label', 'bs-switch');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = Boolean(checked);
  input.setAttribute('aria-label', label);
  input.addEventListener('change', () => onChange(input.checked));
  wrap.append(input, el('span', 'bs-switch__track'));
  return wrap;
}

function normalizeProfiles(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).map(([id, v]) => ({ id, ...(v && typeof v === 'object' ? v : {}) }));
  }
  return [];
}

function formatReceiptTime(ts) {
  if (!Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function statusBadgeSpec(status) {
  if (status === 'committed') return { cls: 'badge badge--ok', label: '已提交' };
  if (status === 'cancelled') return { cls: 'badge badge--warn', label: '已取消' };
  if (status === 'rejected') return { cls: 'badge badge--danger', label: '已拒绝' };
  return { cls: 'badge', label: status || '未知' };
}

function approvalBadgeSpec(mode) {
  if (mode === 'owner-direct') return { cls: 'badge badge--accent', label: '本机直通' };
  if (mode === 'desktop-confirm') return { cls: 'badge badge--warn', label: '桌面确认' };
  if (mode === 'read-only') return { cls: 'badge', label: '只读' };
  return { cls: 'badge', label: mode || '受控' };
}

export function mountSettingsView(container, { store }) {
  ensureStyle();
  let query = '';
  let lastState = store.getState();

  container.textContent = '';

  const head = el('header', 'bs-set-head');
  const closeBtn = el('button', 'icon-btn', '×');
  closeBtn.type = 'button';
  closeBtn.style.fontSize = '18px';
  closeBtn.setAttribute('aria-label', '关闭设置');
  closeBtn.title = '关闭设置 (Esc)';
  closeBtn.addEventListener('click', () => store.closeSettings());
  head.append(el('h2', 'bs-set-head__title', '设置'), closeBtn);

  const body = el('div', 'bs-set-body');
  const nav = el('nav', 'bs-set-nav');
  nav.setAttribute('aria-label', '设置分类');

  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'input';
  searchInput.placeholder = '搜索设置…';
  searchInput.setAttribute('aria-label', '搜索设置');
  searchInput.addEventListener('input', () => {
    query = searchInput.value.trim().toLowerCase();
    renderNav(lastState);
    renderPanel(lastState);
  });

  const navList = el('div', 'bs-set-nav__list');
  nav.append(searchInput, navList);

  const main = el('div', 'bs-set-main');
  const panel = el('div', 'bs-set-panel');
  main.appendChild(panel);
  body.append(nav, main);
  container.append(head, body);

  const getVisible = () =>
    query ? CATEGORIES.filter((c) => c.label.toLowerCase().includes(query) || c.keys.includes(query)) : CATEGORIES;

  const resolveActive = (state) => {
    const visible = getVisible();
    const cur = state?.settingsCategory || 'general';
    return visible.some((c) => c.id === cur) ? cur : visible[0]?.id || 'general';
  };

  function renderNav(state) {
    const visible = getVisible();
    const activeId = resolveActive(state);
    navList.textContent = '';
    if (!visible.length) {
      navList.appendChild(el('div', 'empty-state', '无匹配分类'));
      return;
    }
    for (const cat of visible) {
      const btn = el('button', `bs-set-nav__btn${cat.id === activeId ? ' is-active' : ''}`, cat.label);
      btn.type = 'button';
      btn.setAttribute('aria-current', cat.id === activeId ? 'page' : 'false');
      btn.addEventListener('click', () => {
        store.setState({ settingsCategory: cat.id });
        if (cat.id === 'control-plane' && !lastState?.controlPlane) {
          store.refreshControlPlane?.(20);
        }
      });
      navList.appendChild(btn);
    }
  }

  function renderGeneral(state) {
    panel.append(el('h3', 'bs-set-panel__title', '常规'), el('p', 'bs-set-panel__sub', '主题外观与对话执行过程展示偏好'));
    const seg = el('div', 'segmented');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', '主题模式');
    for (const [id, label] of [['light', '浅色'], ['dark', '深色']]) {
      const btn = el('button', `segmented__item${state.theme === id ? ' is-active' : ''}`, label);
      btn.type = 'button';
      btn.addEventListener('click', () => store.setTheme(id));
      seg.appendChild(btn);
    }
    const ui = state.config?.ui || {};
    panel.append(
      createRow('界面主题', '在浅色与深色画布间即时切换', seg),
      createRow('显示执行进度', '在对话流中实时呈现步骤状态与流式进度条', createSwitch('显示执行进度', ui.showProgress !== false, (v) => store.updateConfig({ ui: { ...ui, showProgress: v } }))),
      createRow('显示工具调用详情', '在消息区域展示工具输入参数与执行回执摘要', createSwitch('显示工具调用详情', ui.showToolDetails !== false, (v) => store.updateConfig({ ui: { ...ui, showToolDetails: v } })))
    );
  }

  function renderAppearance(state) {
    panel.append(el('h3', 'bs-set-panel__title', '外观与皮肤'), el('p', 'bs-set-panel__sub', '选择 MCP UI 皮肤预设，立即作用于全局界面密度与色阶'));
    const grid = el('div', 'bs-skin-grid');
    for (const skin of SKINS) {
      const active = (state.mcpUiSkin || 'studio') === skin.id;
      const card = el('button', `bs-skin-card${active ? ' is-active' : ''}`);
      card.type = 'button';
      card.setAttribute('aria-pressed', active ? 'true' : 'false');
      card.addEventListener('click', () => store.setSkin(skin.id));
      const bar = el('div', 'bs-skin-card__bar');
      for (const hex of skin.swatches) {
        const sw = el('span', 'bs-skin-card__swatch');
        sw.style.background = hex;
        bar.appendChild(sw);
      }
      const top = el('div', 'bs-skin-card__head');
      top.appendChild(el('span', 'bs-skin-card__name', `${skin.name} (${skin.id})`));
      if (active) top.appendChild(el('span', 'badge badge--accent', '当前'));
      card.append(bar, top, el('div', 'bs-skin-card__desc', skin.desc));
      grid.appendChild(card);
    }
    panel.appendChild(grid);
  }

  function renderModels(state) {
    panel.append(el('h3', 'bs-set-panel__title', '模型接入'), el('p', 'bs-set-panel__sub', '当前资料库已配置的模型通道（仅展示脱敏密钥状态，不显示明文）'));
    const profiles = normalizeProfiles(state.config?.profiles);
    const activeRef = state.config?.activeProfile || state.config?.activeProfileId || state.config?.defaultProfile || '';
    if (!profiles.length) {
      panel.appendChild(el('div', 'empty-state', '尚未发现模型接入配置'));
      return;
    }
    for (const p of profiles) {
      const name = p?.name || p?.id || '未命名配置';
      const isActive = Boolean(p?.active) || (activeRef && (p?.id === activeRef || p?.name === activeRef));
      const desc = el('div', 'setting-row__desc bs-mono', `模型：${p?.model || '默认'} · 端点：${p?.baseUrl || '内置默认'}`);
      const right = el('div', 'bs-set-inline');
      if (isActive) right.appendChild(el('span', 'badge badge--accent', '当前启用'));
      const masked = typeof p?.apiKeyMasked === 'string' && p.apiKeyMasked.trim() ? p.apiKeyMasked.trim() : p?.hasKey ? '已配置密钥' : '未配置密钥';
      right.appendChild(el('span', `badge${p?.hasKey || p?.apiKeyMasked ? ' badge--ok' : ''}`, masked));
      panel.appendChild(createRow(name, desc, right));
    }
  }

  function renderData(state) {
    panel.append(el('h3', 'bs-set-panel__title', '数据与资料库'), el('p', 'bs-set-panel__sub', 'DataGovernor 并发保护状态与当前可用 Vault 列表'));
    const gov = state.governorStatus || {};
    const readonly = gov.readonly === true || gov.mode === 'FENCED_READONLY';
    const refreshBtn = el('button', 'btn-text', '刷新状态');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => { store.refreshAll?.(); store.toast?.('正在刷新资料库与围栏状态', 'info'); });
    const permWrap = el('div', 'bs-set-inline');
    permWrap.append(el('span', `badge ${readonly ? 'badge--warn' : 'badge--ok'}`, readonly ? '只读拦截' : '可正常写入'), refreshBtn);
    panel.append(
      el('div', 'section-heading', 'DataGovernor 状态'),
      createRow('运行模式', '桌面端与 Web 端共享数据目录时的租约保护状态', el('span', `badge ${readonly ? 'badge--warn' : 'badge--ok'}`, gov.mode || '未知')),
      createRow('配置指纹（profileHash）', '用于识别当前数据目录实例', el('span', 'bs-mono', gov.profileHash || '—')),
      createRow('写入权限', gov.fenceReason || '未触发围栏拦截', permWrap),
      el('div', 'section-heading', '资料库（Vaults）')
    );
    const vaults = Array.isArray(state.vaults) ? state.vaults : [];
    if (!vaults.length) {
      panel.appendChild(el('div', 'empty-state', '暂无已登记资料库'));
      return;
    }
    for (const v of vaults) {
      const isActive = v.id === state.activeVaultId;
      panel.appendChild(createRow(v.name || v.id || '默认资料库', el('div', 'setting-row__desc bs-mono', v.path || v.root || v.id || ''), el('span', `badge${isActive ? ' badge--accent' : ''}`, isActive ? '当前资料库' : '可用')));
    }
  }

  function renderLauncher(state) {
    panel.append(el('h3', 'bs-set-panel__title', '启动器与热更新'), el('p', 'bs-set-panel__sub', '命令行入口参考与 Wave 3 CAS 热更新资产包'), el('div', 'section-heading', 'CLI 与快捷启动'));
    for (const item of LAUNCHER_REFS) {
      const right = el('div', 'bs-set-inline');
      right.style.maxWidth = '55%';
      const copyBtn = el('button', 'btn-text', '复制');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(item.cmd).then(() => store.toast?.('已复制命令', 'success'), () => store.toast?.('复制失败，请手动选中', 'warning'));
      });
      right.append(el('code', 'bs-code-inline', item.cmd), copyBtn);
      panel.appendChild(createRow(item.title, item.desc, right));
    }
    panel.appendChild(el('div', 'section-heading', 'Wave 3 CAS 资产包'));
    const packs = Array.isArray(state.casPacks) ? state.casPacks : [];
    if (!packs.length) {
      panel.appendChild(el('div', 'empty-state', '当前未加载外部 CAS 热更新包'));
      return;
    }
    for (const pack of packs) {
      const meta = [pack.version ? `v${pack.version}` : '', pack.slot || '', pack.digest ? String(pack.digest).slice(0, 12) : ''].filter(Boolean).join(' · ');
      panel.appendChild(createRow(pack.name || pack.id || '未命名资产包', el('div', 'setting-row__desc bs-mono', meta || 'CAS Pack'), el('span', `badge${pack.active || pack.status === 'active' ? ' badge--ok' : ''}`, pack.status || (pack.active ? '已启用' : '已安装'))));
    }
  }

  function renderControlPlane(state) {
    const cp = state.controlPlane || null;
    const connected = Boolean(cp?.connected);
    const desktop = cp?.desktop || null;
    const caps = cp?.capabilities || { total: 0, readOnlyCount: 0, ownerDirectCount: 0, desktopConfirmCount: 0, samples: {} };
    const receipts = Array.isArray(cp?.receipts) ? cp.receipts : [];

    const headBar = el('div', 'bs-cp-headbar');
    headBar.appendChild(el('h3', 'bs-set-panel__title', '控制平面与回执'));
    const refreshBtn = el('button', 'btn-subtle', '刷新回执');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => {
      store.refreshControlPlane?.(20).then(() => store.toast?.('控制平面状态已刷新', 'info'));
    });
    headBar.appendChild(refreshBtn);

    panel.append(
      headBar,
      el('p', 'bs-set-panel__sub', '只读观测本机 CLI Bridge 与 MCP 无头 AG-Set 控制平面能力、双层审批边界及持久化加密回执（不直写桌面数据目录）')
    );

    const grid = el('div', 'bs-cp-grid');

    const statConn = el('div', 'bs-cp-stat');
    const connLabel = el('div', 'bs-cp-stat__label');
    connLabel.append(
      el('span', '', '桌面桥接'),
      el('span', `badge ${connected ? 'badge--ok' : 'badge--warn'}`, connected ? '已连接' : '未连接')
    );
    statConn.append(
      connLabel,
      el('div', 'bs-cp-stat__value', connected ? `Bot Studio ${desktop?.version || '1.0.39'}` : '桌面端离线'),
      el('div', 'bs-cp-stat__sub bs-mono', connected ? `127.0.0.1:${desktop?.port || '—'} · ${desktop?.authKind || 'owner'}` : (cp?.reason || '启动 Bot Studio.app 后可查看'))
    );

    const statCaps = el('div', 'bs-cp-stat');
    const capsLabel = el('div', 'bs-cp-stat__label');
    capsLabel.append(el('span', '', 'AG-Set 能力'), el('span', 'badge badge--accent', '双层门禁'));
    statCaps.append(
      capsLabel,
      el('div', 'bs-cp-stat__value', `${caps.total || 0} 项受管动作`),
      el('div', 'bs-cp-stat__sub', `直通 ${caps.ownerDirectCount || 0} · 确认 ${caps.desktopConfirmCount || 0} · 只读 ${caps.readOnlyCount || 0}`)
    );

    const statRcpt = el('div', 'bs-cp-stat');
    const rcptLabel = el('div', 'bs-cp-stat__label');
    rcptLabel.append(el('span', '', '持久化账本'), el('span', 'badge', '0600 落盘'));
    statRcpt.append(
      rcptLabel,
      el('div', 'bs-cp-stat__value', `${receipts.length} 条近期回执`),
      el('div', 'bs-cp-stat__sub', 'UUID v4 幂等 · SHA-256 校验')
    );

    grid.append(statConn, statCaps, statRcpt);
    panel.appendChild(grid);

    panel.appendChild(el('div', 'section-heading', '无头控制命令（CLI / MCP）'));
    for (const item of CONTROL_PLANE_REFS) {
      const right = el('div', 'bs-set-inline');
      right.style.maxWidth = '55%';
      const copyBtn = el('button', 'btn-text', '复制');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(item.cmd).then(
          () => store.toast?.('已复制命令', 'success'),
          () => store.toast?.('复制失败，请手动选中', 'warning')
        );
      });
      right.append(el('code', 'bs-code-inline', item.cmd), copyBtn);
      panel.appendChild(createRow(item.title, item.desc, right));
    }

    panel.appendChild(el('div', 'section-heading', '最近持久化回执（setrcpt_*）'));
    if (!receipts.length) {
      panel.appendChild(
        el(
          'div',
          'empty-state',
          connected
            ? '当前账本尚无设置变更回执，使用 CLI 或 MCP 执行设置变更后将自动记录在此'
            : '桌面端 CLI Bridge 当前未连接，启动 Bot Studio.app 后点击上方「刷新回执」即可查看'
        )
      );
    } else {
      const list = el('div', 'bs-rcpt-list');
      for (const r of receipts) {
        const card = el('div', 'bs-rcpt-item');
        const top = el('div', 'bs-rcpt-item__top');
        const title = el('div', 'bs-rcpt-item__title');
        const stSpec = statusBadgeSpec(r.status);
        const apSpec = approvalBadgeSpec(r.approvalMode);
        const actionLabel = r.actionId || r.operation || 'settings';
        title.append(
          el('span', '', r.resultName ? `${actionLabel} · ${r.resultName}` : actionLabel),
          el('span', stSpec.cls, stSpec.label),
          el('span', apSpec.cls, apSpec.label)
        );
        const timeText = `${formatReceiptTime(r.committedAt)}${Number.isFinite(r.durationMs) ? ` · ${r.durationMs}ms` : ''}`;
        top.append(title, el('span', 'bs-mono', timeText));

        const meta = el('div', 'bs-rcpt-item__meta');
        const hashWrap = el('div', 'bs-rcpt-item__hash');
        const revPart =
          Number.isSafeInteger(r.beforeRevision) || Number.isSafeInteger(r.afterRevision)
            ? `r${r.beforeRevision ?? '—'} → r${r.afterRevision ?? '—'}`
            : null;
        const fieldsPart = Array.isArray(r.resultFields) && r.resultFields.length
          ? `字段 ${r.resultFields.slice(0, 4).join(', ')}${r.resultFields.length > 4 ? '…' : ''}`
          : null;
        const summaryParts = [
          r.receiptId || '—',
          r.botId ? `Bot ${r.botId}` : (r.target ? `目标 ${r.target}` : null),
          revPart,
          fieldsPart,
          r.resultSha256 ? `SHA ${r.resultSha256.slice(0, 12)}` : null,
        ].filter(Boolean);
        hashWrap.appendChild(el('span', '', summaryParts.join(' · ')));

        const copyIdBtn = el('button', 'btn-text', '复制请求 ID');
        copyIdBtn.type = 'button';
        copyIdBtn.addEventListener('click', () => {
          const idToCopy = r.requestId || r.receiptId || '';
          if (!idToCopy) return;
          navigator.clipboard?.writeText(idToCopy).then(
            () => store.toast?.('已复制 requestId，可用于 botstudio settings receipt 查询', 'success'),
            () => store.toast?.('复制失败，请手动选中', 'warning')
          );
        });
        meta.append(hashWrap, copyIdBtn);
        card.append(top, meta);
        if (r.errorMessage) {
          card.appendChild(el('div', 'setting-row__desc', `原因：${r.errorMessage}`));
        }
        list.appendChild(card);
      }
      panel.appendChild(list);
    }

    if (connected && caps.total > 0) {
      panel.appendChild(el('div', 'section-heading', '双层权限边界策略'));
      const renderTierRow = (name, desc, count, badgeCls, sampleList) => {
        const descNode = el('div', 'setting-row__desc');
        descNode.appendChild(el('div', '', desc));
        if (Array.isArray(sampleList) && sampleList.length) {
          const chips = el('div', 'bs-tier-chips');
          for (const id of sampleList) {
            chips.appendChild(el('code', 'bs-code-inline', id));
          }
          descNode.appendChild(chips);
        }
        return createRow(name, descNode, el('span', badgeCls, `${count} 项`));
      };
      panel.append(
        renderTierRow('Tier 1 · 本机直通（owner-direct）', '非破坏、非凭据、非提权的常规配置与机器人创建可直接落盘并签发回执', caps.ownerDirectCount || 0, 'badge badge--accent', caps.samples?.ownerDirect),
        renderTierRow('Tier 2 · 桌面确认（desktop-confirm）', '破坏性删除、密钥/凭据写入、工具或容器提权默认拦截，须桌面显式批准', caps.desktopConfirmCount || 0, 'badge badge--warn', caps.samples?.desktopConfirm),
        renderTierRow('只读查询（read-only）', '配置目录与状态读取，无需写入权限与审批弹窗', caps.readOnlyCount || 0, 'badge', caps.samples?.readOnly)
      );
    }
  }

  function renderPanel(state) {
    const id = resolveActive(state);
    panel.textContent = '';
    if (id === 'general') renderGeneral(state);
    else if (id === 'appearance') renderAppearance(state);
    else if (id === 'models') renderModels(state);
    else if (id === 'data') renderData(state);
    else if (id === 'launcher') renderLauncher(state);
    else if (id === 'control-plane') renderControlPlane(state);
  }

  return {
    update(state) {
      lastState = state || store.getState();
      renderNav(lastState);
      renderPanel(lastState);
    },
    destroy() {
      container.textContent = '';
    },
  };
}
