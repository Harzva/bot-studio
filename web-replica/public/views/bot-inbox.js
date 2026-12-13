import { ENDPOINTS, buildEndpointPath } from '/shared/contract.js';

const VIEW_ID = 'bot-approval-inbox-style';
const WEMEDIA_BOT_ID = 'grok-wemediabot';
const DASHBOARD = 'http://127.0.0.1:3847/#ceo-chat';
const ITEM_ID = /^[\w.-]{1,160}$/;
const WORK_STATES = new Map([
  ['awaiting_review', { label: '待你审批', action: '进入办理 ↗' }],
  ['blocked', { label: '需要处理', action: '处理阻塞 ↗' }],
  ['running', { label: '执行中', action: '查看进度 ↗' }],
]);

function styles() {
  if (document.getElementById(VIEW_ID)) return;
  const node = document.createElement('style');
  node.id = VIEW_ID;
  node.textContent = `
.bot-inbox{flex:0 0 auto;width:min(100%,var(--reading-max));margin:0 auto 10px;min-width:0;color:var(--ink-primary)}
.bot-inbox[hidden]{display:none}
.bot-inbox__head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 3px 7px}
.bot-inbox__title{display:flex;align-items:center;gap:8px;min-width:0;font-size:var(--text-xs);color:var(--ink-secondary)}
.bot-inbox__title strong{font-size:var(--text-sm);color:var(--ink-primary);font-weight:600}
.bot-inbox__badge{font-size:10px;line-height:1;padding:4px 6px;color:var(--accent);background:var(--accent-soft);border-radius:var(--radius-pill);white-space:nowrap}
.bot-inbox__actions{display:flex;align-items:center;gap:10px;flex:0 0 auto}
.bot-inbox__action{border:0;background:transparent;color:var(--ink-secondary);font:inherit;font-size:var(--text-xs);padding:4px 2px;cursor:pointer;text-decoration:none;border-radius:var(--radius-xs)}
.bot-inbox__action:hover{color:var(--accent)}
.bot-inbox__action:focus-visible,.bot-inbox__card:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.bot-inbox__list{display:flex;gap:8px;overflow-x:auto;overflow-y:hidden;padding:2px 3px 7px;scroll-snap-type:x proximity;scrollbar-width:thin;overscroll-behavior-inline:contain}
.bot-inbox__card{display:flex;flex:0 0 148px;min-height:84px;flex-direction:column;justify-content:space-between;gap:8px;padding:10px 11px;color:var(--ink-primary);background:var(--bg-surface);border:1px solid var(--border-hairline);border-radius:var(--radius-md);text-decoration:none;scroll-snap-align:start;transition:background var(--dur-fast) var(--ease-out),border-color var(--dur-fast) var(--ease-out)}
.bot-inbox__card:hover{background:var(--bg-elevated);border-color:var(--accent)}
.bot-inbox__card--work{flex-basis:172px}
.bot-inbox__work-state{font-size:10px;line-height:1.3;color:var(--accent);font-weight:600}
.bot-inbox__card[data-state="blocked"] .bot-inbox__work-state{color:var(--ink-danger,var(--accent))}
.bot-inbox__card[data-state="running"] .bot-inbox__work-state{color:var(--ink-secondary)}
.bot-inbox__card-title{font-size:var(--text-xs);line-height:1.45;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere}
.bot-inbox__card-meta{display:flex;align-items:center;justify-content:space-between;gap:7px;color:var(--ink-secondary);font-size:11px;white-space:nowrap}
.bot-inbox__empty,.bot-inbox__status{min-height:38px;display:flex;align-items:center;padding:0 12px;color:var(--ink-muted);font-size:var(--text-xs)}
@media(max-width:680px){.bot-inbox{margin-bottom:8px}.bot-inbox__head{padding-left:1px;padding-right:1px}.bot-inbox__card{flex-basis:136px;min-height:80px}.bot-inbox__card--work{flex-basis:156px}.bot-inbox__list{margin-right:-2px;padding-left:1px;padding-right:2px}}
@media(prefers-reduced-motion:reduce){.bot-inbox__card,.bot-inbox__action{transition:none}}
`;
  document.head.append(node);
}

function node(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}

function safeDashboardHome(value) {
  try {
    const target = new URL(typeof value === 'string' ? value : DASHBOARD);
    if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(target.hostname) ||
        target.username || target.password || target.pathname !== '/' || target.search || target.hash !== '#ceo-chat') return DASHBOARD;
    return `${target.origin}/#ceo-chat`;
  } catch { return DASHBOARD; }
}

function safeItemHref(item, dashboard) {
  if (!item || !ITEM_ID.test(String(item.id || '')) || typeof item.href !== 'string') return null;
  const origin = new URL(dashboard).origin;
  if (item.kind === 'work') {
    if (!WORK_STATES.has(item.state)) return null;
    const expected = '/#ceo-chat?' + new URLSearchParams({ work: String(item.id) });
    return item.href === expected ? `${origin}${expected}` : null;
  }
  let target;
  try { target = new URL(item.href); } catch { return null; }
  if (target.origin !== origin || target.pathname !== '/' || target.search || target.username || target.password) return null;
  const match = /^#daily-review\?(.+)$/.exec(target.hash);
  if (!match) return null;
  const query = new URLSearchParams(match[1]);
  const params = [...query.entries()];
  if (params.length !== 2 || query.get('id') !== String(item.id) || query.get('kind') !== String(item.kind || '')) return null;
  if (!['draft', 'packet', 'promo'].includes(query.get('kind'))) return null;
  return `${origin}/#daily-review?kind=${encodeURIComponent(query.get('kind'))}&id=${encodeURIComponent(String(item.id))}`;
}

export function mountBotInbox(host, { fetchImpl = window.fetch.bind(window), windowImpl = window } = {}) {
  styles();
  host.className = 'bot-inbox';
  host.setAttribute('aria-label', 'WeMediaBot 待处理事项');
  host.hidden = true;
  let currentId = null;
  let currentData = null;
  let serial = 0;
  let focusTimer = null;
  let visibilityTimer = null;
  let destroyed = false;

  const render = ({ loading = false, error = '', data = currentData } = {}) => {
    if (destroyed) return;
    host.replaceChildren();
    if (!currentId || currentId !== WEMEDIA_BOT_ID || data && data.available !== true) {
      host.hidden = true;
      return;
    }
    host.hidden = false;
    const head = node('div', 'bot-inbox__head');
    const label = node('div', 'bot-inbox__title');
    label.append(node('strong', '', '待处理'));
    if (Number.isFinite(data?.total) && data.total > 0) {
      label.append(node('span', 'bot-inbox__badge', String(data.total)));
    }
    const actions = node('div', 'bot-inbox__actions');
    const home = node('a', 'bot-inbox__action', '审批工作台 ↗');
    const dashboard = safeDashboardHome(data?.home);
    home.href = dashboard;
    home.target = '_blank';
    home.rel = 'noopener noreferrer';
    home.setAttribute('aria-label', '在新窗口打开 WeMediaBot CEO 审批工作台');
    actions.append(home);
    const refresh = node('button', 'bot-inbox__action', loading ? '读取中…' : '刷新');
    refresh.type = 'button';
    refresh.disabled = loading;
    refresh.addEventListener('click', () => void load());
    actions.append(refresh);
    head.append(label, actions);
    host.append(head);

    if (loading && !data) {
      host.append(node('div', 'bot-inbox__status', '正在读取待处理事项…'));
      return;
    }
    if (error) {
      const status = node('div', 'bot-inbox__status', data ? '刷新失败，当前显示上次读取结果' : '待办暂时无法读取');
      status.setAttribute('role', 'status');
      host.append(status);
      if (!data) return;
    }
    if (loading && data) {
      const status = node('div', 'bot-inbox__status', '正在同步最新待办…');
      status.setAttribute('role', 'status');
      host.append(status);
    }
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      host.append(node('div', 'bot-inbox__empty', '当前没有待你处理的事项'));
      return;
    }
    const list = node('nav', 'bot-inbox__list');
    list.setAttribute('aria-label', '管家任务与待审批项目');
    for (const item of items.slice(0, 24)) {
      const href = safeItemHref(item, dashboard);
      if (!href) continue;
      const card = node('a', 'bot-inbox__card');
      const workState = item.kind === 'work' ? WORK_STATES.get(item.state) : null;
      if (workState) {
        card.classList.add('bot-inbox__card--work');
        card.dataset.state = item.state;
      }
      card.href = href;
      card.target = '_blank';
      card.rel = 'noopener noreferrer';
      card.setAttribute('aria-label', `${item.title || '待审核事项'}，打开指定审批项`);
      if (workState) card.append(node('span', 'bot-inbox__work-state', workState.label));
      card.append(node('span', 'bot-inbox__card-title', String(item.title || '待审核事项').slice(0, 120)));
      const meta = node('span', 'bot-inbox__card-meta');
      meta.append(node('span', '', String(item.brand || (workState ? '管家任务' : '内容审核')).slice(0, 32)), node('span', '', workState?.action || '查看 ↗'));
      card.append(meta);
      list.append(card);
    }
    if (!list.childElementCount) {
      host.append(node('div', 'bot-inbox__status', '暂时没有可打开的审批项'));
    } else {
      host.append(list);
      if (Number.isFinite(data?.total) && data.total > items.length) {
        host.append(node('div', 'bot-inbox__status', `显示 ${items.length} 项，共 ${data.total} 项`));
      }
    }
  };

  async function load() {
    const botId = currentId;
    if (destroyed || botId !== WEMEDIA_BOT_ID) { render(); return; }
    const request = ++serial;
    render({ loading: true });
    try {
      const endpoint = buildEndpointPath(ENDPOINTS.BOT_INBOX, { id: botId });
      const response = await fetchImpl(endpoint, { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error('inbox_unavailable');
      const data = await response.json();
      if (request !== serial || botId !== currentId || destroyed) return;
      if (data?.botId !== botId) throw new Error('inbox_mismatch');
      currentData = data;
      render({ data });
    } catch {
      if (request === serial && botId === currentId && !destroyed) render({ error: 'unavailable', data: currentData });
    }
  }

  const onFocus = () => {
    clearTimeout(focusTimer);
    focusTimer = setTimeout(() => void load(), 180);
  };
  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      clearTimeout(visibilityTimer);
      visibilityTimer = setTimeout(() => void load(), 180);
    }
  };
  windowImpl.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibility);

  return {
    setBot(bot) {
      const nextId = typeof bot?.id === 'string' ? bot.id : null;
      if (nextId === currentId) return;
      currentId = nextId;
      ++serial;
      if (currentId === WEMEDIA_BOT_ID) void load();
      else render();
    },
    refresh: load,
    destroy() {
      destroyed = true;
      ++serial;
      clearTimeout(focusTimer);
      clearTimeout(visibilityTimer);
      windowImpl.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      host.replaceChildren();
      host.hidden = true;
    },
  };
}
