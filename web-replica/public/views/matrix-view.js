// Bot Studio Web Replica — Matrix View (Multi-Bot Concurrent Canvas)

const STYLE_ID = 'bs-matrix-view-style';
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 1.5;
const ZOOM_STEP = 0.1;

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = `
.matrix-toolbar__meta{display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap}
.matrix-toolbar__count{font-size:var(--text-sm);font-weight:600;color:var(--ink-primary);white-space:nowrap}
.matrix-toolbar__hint{font-size:var(--text-xs);color:var(--ink-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.matrix-toolbar__controls{display:flex;align-items:center;gap:4px;flex:0 0 auto}
.matrix-toolbar__zoom{min-width:48px;text-align:center;font-variant-numeric:tabular-nums}
.matrix-viewport.is-panning{cursor:grabbing;user-select:none}
.matrix-empty{padding:48px 24px;color:var(--ink-muted);font-size:var(--text-sm);text-align:center;width:100%}
.matrix-card__head{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border-hairline)}
.matrix-card__id{display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 auto}
.matrix-card__avatar-btn{border:0;background:transparent;padding:0;border-radius:var(--radius-pill);cursor:pointer;display:inline-flex;flex:0 0 auto}
.matrix-card__meta{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}
.matrix-card__name{font-size:var(--text-sm);font-weight:600;color:var(--ink-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.matrix-card__status{display:inline-flex;align-items:center;gap:5px;font-size:var(--text-xs);color:var(--ink-muted)}
.matrix-card__status.is-running{color:var(--accent)}
.matrix-card__open{padding:4px 8px;font-size:var(--text-xs);color:var(--ink-secondary);flex:0 0 auto}
.matrix-card__open:hover{color:var(--ink-primary)}
.matrix-card__body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column}
.matrix-card__idle{flex:1 1 auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:8px 0}
.matrix-card__idle-hint{font-size:var(--text-xs);color:var(--ink-muted)}
.matrix-card__thread{display:flex;flex-direction:column;gap:8px;min-height:0}
.matrix-msg{max-width:88%;padding:6px 10px;border-radius:var(--radius-md);font-size:var(--text-sm);line-height:1.48;white-space:pre-wrap;word-break:break-word;color:var(--ink-primary)}
.matrix-msg--user{align-self:flex-end;background:var(--bg-user-bubble);border-bottom-right-radius:var(--radius-xs)}
.matrix-msg--assistant{align-self:flex-start;background:var(--bg-surface);border-bottom-left-radius:var(--radius-xs)}
.matrix-msg--streaming{border-left:2px solid var(--accent)}
.matrix-card__composer{flex:0 0 auto;min-height:48px;max-height:120px;padding:8px 10px;border-top:1px solid var(--border-hairline);display:flex;align-items:flex-end;gap:8px;background:var(--bg-elevated)}
.matrix-card__input{flex:1 1 auto;min-width:0;min-height:32px;max-height:96px;border:1px solid var(--border-input);border-radius:16px;background:var(--bg-canvas);color:var(--ink-primary);padding:6px 10px;font-size:var(--text-sm);line-height:1.4;resize:none;outline:none;transition:border-color var(--dur-fast) var(--ease-out)}
.matrix-card__input::placeholder{color:var(--ink-muted)}
.matrix-card__input:focus{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}
.matrix-card__composer .composer-pill__send{flex:0 0 32px;width:32px;height:32px}`;
  document.head.appendChild(s);
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function btn(cls, text, title) {
  const b = el('button', cls, text);
  b.type = 'button';
  if (title) { b.title = title; b.setAttribute('aria-label', title); }
  return b;
}

const clampZoom = (z) => Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z)) * 100) / 100;

export function mountMatrixView(container, { store, avatarBridge }) {
  ensureStyles();
  container.replaceChildren();

  const root = el('section', 'matrix-view');
  const toolbar = el('header', 'matrix-toolbar');
  const meta = el('div', 'matrix-toolbar__meta');
  const countEl = el('span', 'matrix-toolbar__count', '0 位伙伴');
  const hintEl = el('span', 'matrix-toolbar__hint', '拖动/缩放浏览 · 独立输入与对话');
  meta.append(countEl, hintEl);

  const controls = el('div', 'matrix-toolbar__controls');
  const zoomOutBtn = btn('icon-btn', '−', '缩小');
  const zoomResetBtn = btn('btn-text matrix-toolbar__zoom', '100%', '重置缩放');
  const zoomInBtn = btn('icon-btn', '+', '放大');
  const arrangeBtn = btn('btn-subtle', '整理排列');
  controls.append(zoomOutBtn, zoomResetBtn, zoomInBtn, arrangeBtn);
  toolbar.append(meta, controls);

  const viewport = el('div', 'matrix-viewport');
  const canvas = el('div', 'matrix-canvas');
  viewport.append(canvas);
  root.append(toolbar, viewport);
  container.append(root);

  let zoom = 1;
  let state = store.getState();
  const cards = new Map();

  const applyZoom = (nextZoom, resetScroll = false) => {
    zoom = clampZoom(nextZoom);
    canvas.style.transform = zoom === 1 ? '' : `scale(${zoom})`;
    canvas.style.width = zoom === 1 ? '' : `${100 / zoom}%`;
    zoomResetBtn.textContent = `${Math.round(zoom * 100)}%`;
    zoomOutBtn.disabled = zoom <= MIN_ZOOM;
    zoomInBtn.disabled = zoom >= MAX_ZOOM;
    if (resetScroll) viewport.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
  };

  zoomOutBtn.addEventListener('click', () => applyZoom(zoom - ZOOM_STEP));
  zoomInBtn.addEventListener('click', () => applyZoom(zoom + ZOOM_STEP));
  zoomResetBtn.addEventListener('click', () => applyZoom(1));
  arrangeBtn.addEventListener('click', () => applyZoom(1, true));

  const onWheel = (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    applyZoom(zoom + (e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
  };
  viewport.addEventListener('wheel', onWheel, { passive: false });

  let pan = null;
  const onPointerDown = (e) => {
    if (e.button !== 0 || e.target.closest('.matrix-card')) return;
    pan = { x: e.clientX, y: e.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
    viewport.classList.add('is-panning');
  };
  const onPointerMove = (e) => {
    if (!pan) return;
    viewport.scrollLeft = pan.left - (e.clientX - pan.x);
    viewport.scrollTop = pan.top - (e.clientY - pan.y);
  };
  const onPointerUp = () => {
    if (!pan) return;
    pan = null;
    viewport.classList.remove('is-panning');
  };
  viewport.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);

  const observer = typeof IntersectionObserver !== 'undefined'
    ? new IntersectionObserver((entries) => {
      for (const entry of entries) entry.target.classList.toggle('is-offscreen', !entry.isIntersecting);
    }, { root: viewport, threshold: 0.01 })
    : null;

  const resizeInput = (input) => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(Math.max(input.scrollHeight, 32), 96)}px`;
  };

  function createCard(bot) {
    const botId = bot.id;
    const card = el('article', 'matrix-card');
    card.dataset.botId = botId;

    const head = el('header', 'matrix-card__head');
    const idWrap = el('div', 'matrix-card__id');
    const avatarBtn = btn('matrix-card__avatar-btn', '', `打开 ${bot.name || botId} 聊天`);
    const metaWrap = el('div', 'matrix-card__meta');
    const nameEl = el('span', 'matrix-card__name');
    const statusEl = el('span', 'matrix-card__status');
    const statusDot = el('span', 'status-dot');
    const statusText = el('span', '', '待命中');
    statusEl.append(statusDot, statusText);
    metaWrap.append(nameEl, statusEl);
    idWrap.append(avatarBtn, metaWrap);

    const openBtn = btn('btn-text matrix-card__open', '打开聊天');
    const openChat = () => { store.selectBot?.(botId); store.setView?.('chat'); };
    avatarBtn.addEventListener('click', openChat);
    openBtn.addEventListener('click', openChat);
    head.append(idWrap, openBtn);

    const body = el('div', 'matrix-card__body');
    const composer = el('div', 'matrix-card__composer');
    const input = el('textarea', 'matrix-card__input');
    input.rows = 1;
    input.placeholder = '说点什么…';
    input.value = store.getDraft?.(botId) || '';

    const sendBtn = btn('composer-pill__send', '↑', '发送');
    composer.append(input, sendBtn);
    card.append(head, body, composer);

    const rec = {
      el: card, avatarBtn, nameEl, statusEl, statusDot, statusText, body, input, sendBtn,
      composing: false, autoFollow: true, lastAvatarKey: '', lastBodyKey: '', activeRunId: null,
    };

    body.addEventListener('scroll', () => {
      rec.autoFollow = body.scrollHeight - body.scrollTop - body.clientHeight < 28;
    });
    input.addEventListener('compositionstart', () => { rec.composing = true; });
    input.addEventListener('compositionend', () => { rec.composing = false; });
    input.addEventListener('input', () => { store.setDraft?.(botId, input.value); resizeInput(input); });

    const triggerSend = () => {
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      store.setDraft?.(botId, '');
      resizeInput(input);
      rec.autoFollow = true;
      store.sendChat?.(botId, text);
    };

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !rec.composing && !e.isComposing) {
        e.preventDefault();
        if (!rec.activeRunId) triggerSend();
      }
    });
    sendBtn.addEventListener('click', () => {
      if (rec.activeRunId) store.abortRun?.(rec.activeRunId);
      else triggerSend();
    });

    if (observer) observer.observe(card);
    return rec;
  }

  function syncCard(rec, bot) {
    const messages = store.getBotMessages?.(bot.id) || [];
    const run = store.getActiveRunForBot?.(bot.id) || null;
    const running = Boolean(run);
    const runId = run ? (run.id || run.runId || 'active') : null;
    const streamText = run ? String(run.accumulated ?? run.text ?? run.partialText ?? run.content ?? '') : '';
    const avatarId = bot.avatar || 'nova';
    const pose = running ? 'thinking' : 'idle';

    rec.activeRunId = runId;
    rec.nameEl.textContent = bot.name || bot.id;
    rec.statusEl.classList.toggle('is-running', running);
    rec.statusDot.className = running ? 'status-dot status-dot--running' : 'status-dot';
    rec.statusText.textContent = running ? '回复中…' : '待命中';

    const avatarKey = `${avatarId}:${pose}:${bot.name || ''}`;
    if (rec.lastAvatarKey !== avatarKey) {
      rec.lastAvatarKey = avatarKey;
      rec.avatarBtn.replaceChildren(avatarBridge.renderAvatarElement(avatarId, { size: 'sm', name: bot.name, pose }));
    }

    if (document.activeElement !== rec.input) {
      const draft = store.getDraft?.(bot.id) || '';
      if (rec.input.value !== draft) { rec.input.value = draft; resizeInput(rec.input); }
    }

    rec.sendBtn.classList.toggle('is-stop', running);
    rec.sendBtn.textContent = running ? '■' : '↑';
    rec.sendBtn.setAttribute('aria-label', running ? '停止生成' : '发送');

    if (messages.length === 0 && !running) {
      const idleKey = `idle:${avatarId}:${bot.name || ''}`;
      if (rec.lastBodyKey !== idleKey) {
        rec.lastBodyKey = idleKey;
        const idleWrap = el('div', 'matrix-card__idle');
        idleWrap.append(
          avatarBridge.renderAvatarElement(avatarId, { size: 'xl', name: bot.name, pose: 'idle' }),
          el('span', 'matrix-card__idle-hint', '待命中')
        );
        rec.body.replaceChildren(idleWrap);
      }
      return;
    }

    const lastMsg = messages[messages.length - 1];
    const lastText = lastMsg ? String(lastMsg.content ?? lastMsg.text ?? '') : '';
    const bodyKey = `t:${messages.length}:${lastMsg?.id || ''}:${lastText.length}:${runId || ''}:${streamText.length}`;
    if (rec.lastBodyKey === bodyKey) return;
    rec.lastBodyKey = bodyKey;

    const thread = el('div', 'matrix-card__thread');
    for (const msg of messages) {
      const cls = msg.role === 'user' ? 'matrix-msg matrix-msg--user' : 'matrix-msg matrix-msg--assistant';
      thread.append(el('div', cls, String(msg.content ?? msg.text ?? '')));
    }
    if (running) {
      thread.append(el('div', 'matrix-msg matrix-msg--assistant matrix-msg--streaming', streamText || '正在思考…'));
    }
    rec.body.replaceChildren(thread);
    if (rec.autoFollow) rec.body.scrollTop = rec.body.scrollHeight;
  }

  function update(nextState) {
    state = nextState || store.getState();
    const bots = state?.bots || [];
    countEl.textContent = `${bots.length} 位伙伴`;

    const activeIds = new Set(bots.map((b) => b.id));
    for (const [id, rec] of cards.entries()) {
      if (!activeIds.has(id)) {
        if (observer) observer.unobserve(rec.el);
        rec.el.remove();
        cards.delete(id);
      }
    }

    const emptyNode = canvas.querySelector('.matrix-empty');
    if (bots.length === 0) {
      if (!emptyNode) canvas.replaceChildren(el('div', 'matrix-empty', '暂无伙伴，请在左侧新建一个 Bot'));
      return;
    }
    if (emptyNode) emptyNode.remove();

    bots.forEach((bot, idx) => {
      let rec = cards.get(bot.id);
      if (!rec) { rec = createCard(bot); cards.set(bot.id, rec); }
      if (canvas.children[idx] !== rec.el) canvas.insertBefore(rec.el, canvas.children[idx] || null);
      syncCard(rec, bot);
    });
  }

  applyZoom(1);
  update(state);

  return {
    update,
    destroy() {
      viewport.removeEventListener('wheel', onWheel);
      viewport.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      if (observer) observer.disconnect();
      cards.clear();
      container.replaceChildren();
    },
  };
}
