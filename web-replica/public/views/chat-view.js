// Bot Studio Web Replica — Chat View (Pure DOM, IME-safe rename, 32-avatar picker, reading ticks)

import { mountBotInbox } from './bot-inbox.js';

const STYLE_ID = 'bs-chat-view-style';

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = `
.chat-shell{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;position:relative;background:var(--bg-canvas);overflow:hidden}
.chat-header{flex:0 0 auto;border-bottom:1px solid var(--border-hairline);padding:10px 20px}
.chat-header__inner{max-width:var(--reading-max);margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;position:relative}
.chat-header__id{display:flex;align-items:center;gap:10px;min-width:0;position:relative}
.chat-avatar-btn{border:0;background:transparent;padding:2px;border-radius:var(--radius-pill);cursor:pointer;display:inline-flex;transition:transform var(--dur-fast) var(--ease-out)}
.chat-avatar-btn:hover{transform:scale(1.06)}
.chat-name-wrap{display:flex;align-items:center;gap:6px;min-width:0}
.chat-name{font-size:var(--text-md);font-weight:600;color:var(--ink-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:260px}
.chat-rename-btn{opacity:0;transition:opacity var(--dur-fast) var(--ease-out)}
.chat-name-wrap:hover .chat-rename-btn,.chat-rename-btn:focus-visible{opacity:1}
.chat-rename-input{width:180px;max-width:220px;padding:4px 8px;font-size:var(--text-sm)}
.chat-avatar-popover{left:0;right:auto;width:304px}
.chat-body{flex:1 1 auto;min-height:0;position:relative;display:flex;flex-direction:column;overflow:hidden}
.chat-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;padding:20px 24px 28px}
.chat-messages{max-width:var(--reading-max);margin:0 auto;display:flex;flex-direction:column;gap:16px}
.chat-msg{display:flex;gap:10px;align-items:flex-start}
.chat-msg--user{justify-content:flex-end}
.chat-bubble{max-width:min(82%,640px);padding:10px 14px;border-radius:var(--radius-lg);font-size:var(--text-base);line-height:1.58;word-break:break-word}
.chat-msg--user .chat-bubble{background:var(--bg-user-bubble);color:var(--ink-primary);white-space:pre-wrap;border-bottom-right-radius:var(--radius-xs)}
.chat-msg--assistant .chat-bubble{background:transparent;padding:4px 2px;max-width:100%;flex:1 1 auto;min-width:0}
.chat-stream-bar{display:flex;align-items:center;gap:8px;margin-top:8px;font-size:var(--text-xs);color:var(--ink-secondary)}
.chat-ticks{position:absolute;left:10px;top:50%;transform:translateY(-50%);display:flex;flex-direction:column;gap:6px;z-index:var(--z-sticky);padding:6px 4px}
.chat-tick{width:14px;height:10px;padding:0;border:0;background:transparent;display:flex;align-items:center;cursor:pointer;position:relative}
.chat-tick::before{content:"";display:block;width:10px;height:2px;border-radius:2px;background:var(--border-input);transition:width var(--dur-fast) var(--ease-out),background var(--dur-fast) var(--ease-out)}
.chat-tick:hover::before,.chat-tick:focus-visible::before,.chat-tick.is-active::before{width:16px;background:var(--accent)}
.chat-tick-preview{position:absolute;left:22px;top:50%;transform:translateY(-50%);width:210px;padding:7px 10px;border-radius:var(--radius-sm);background:var(--bg-elevated);border:1px solid var(--border-hairline);box-shadow:var(--shadow-md);color:var(--ink-primary);font-size:var(--text-xs);line-height:1.4;pointer-events:none;z-index:var(--z-popover);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.chat-latest-btn{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);z-index:var(--z-sticky);box-shadow:var(--shadow-md);border-radius:var(--radius-pill);padding:6px 14px}
.chat-composer{flex:0 0 auto;padding:10px 20px 16px;background:var(--bg-canvas)}
.chat-composer__inner{max-width:var(--reading-max);margin:0 auto}
@media(max-width:680px){.chat-ticks{display:none}.chat-scroll{padding:14px 14px 24px}}
`;
  document.head.appendChild(s);
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function activeBot(state) {
  const bots = state?.bots || [];
  const id = state?.selectedBotId || state?.activeBotId;
  return bots.find((b) => b.id === id) || bots[0] || null;
}

export function mountChatView(container, { store, avatarBridge, renderMarkdownToFragment }) {
  ensureStyles();
  container.replaceChildren();

  const shell = el('section', 'chat-shell');
  const header = el('header', 'chat-header');
  const headerInner = el('div', 'chat-header__inner');
  const idWrap = el('div', 'chat-header__id');
  const avatarBtn = el('button', 'chat-avatar-btn');
  avatarBtn.type = 'button';
  avatarBtn.setAttribute('aria-label', '更换 Bot 头像');
  const nameWrap = el('div', 'chat-name-wrap');
  const nameSpan = el('span', 'chat-name');
  const renameBtn = el('button', 'icon-btn chat-rename-btn', '✎');
  renameBtn.type = 'button';
  renameBtn.title = '重命名 Bot';
  renameBtn.setAttribute('aria-label', '重命名 Bot');
  nameWrap.append(nameSpan, renameBtn);
  const modelPill = el('span', 'badge');
  idWrap.append(avatarBtn, nameWrap);
  headerInner.append(idWrap, modelPill);
  header.append(headerInner);

  const body = el('div', 'chat-body');
  const ticksNav = el('nav', 'chat-ticks');
  ticksNav.setAttribute('aria-label', '对话进度标尺');
  ticksNav.hidden = true;
  const scrollEl = el('div', 'chat-scroll');
  const listEl = el('div', 'chat-messages');
  scrollEl.append(listEl);
  const latestBtn = el('button', 'btn-subtle chat-latest-btn', '回到最新');
  latestBtn.type = 'button';
  latestBtn.hidden = true;
  body.append(ticksNav, scrollEl, latestBtn);

  const composer = el('div', 'chat-composer');
  const composerInner = el('div', 'chat-composer__inner');
  const pill = el('div', 'composer-pill');
  const input = el('textarea', 'composer-pill__input');
  input.rows = 1;
  input.placeholder = '输入消息，Enter 发送，Shift+Enter 换行…';
  const sendBtn = el('button', 'composer-pill__send', '↑');
  sendBtn.type = 'button';
  sendBtn.setAttribute('aria-label', '发送');
  pill.append(input, sendBtn);
  const botInboxHost = el('section', 'bot-inbox');
  const botInbox = mountBotInbox(botInboxHost);
  composerInner.append(botInboxHost, pill);
  composer.append(composerInner);

  shell.append(header, body, composer);
  container.append(shell);

  let state = store.getState();
  let lastBotId = null;
  let pickerEl = null;
  let renaming = false;
  let composing = false;
  let autoFollow = true;
  let activeTickIdx = -1;

  const closePicker = () => {
    if (pickerEl) { pickerEl.remove(); pickerEl = null; }
  };

  const onDocClick = (e) => {
    if (pickerEl && !pickerEl.contains(e.target) && !avatarBtn.contains(e.target)) closePicker();
  };
  document.addEventListener('click', onDocClick);

  const syncTextareaHeight = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  };

  const scrollToBottom = (smooth = false) => {
    scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  };

  scrollEl.addEventListener('scroll', () => {
    const gap = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
    autoFollow = gap < 36;
    latestBtn.hidden = autoFollow;
  });

  latestBtn.addEventListener('click', () => {
    autoFollow = true;
    latestBtn.hidden = true;
    scrollToBottom(true);
  });

  avatarBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const bot = activeBot(state);
    if (!bot) return;
    if (pickerEl) { closePicker(); return; }
    pickerEl = el('div', 'popover chat-avatar-popover');
    const grid = el('div', 'avatar-picker-grid');
    for (const ch of (avatarBridge.listCharacters?.() || [])) {
      const cell = el('button', 'avatar-picker-cell');
      cell.type = 'button';
      if (bot.avatar === ch.id) cell.classList.add('is-selected');
      cell.title = ch.desc ? `${ch.name} · ${ch.desc}` : ch.name;
      const av = avatarBridge.renderAvatarElement(ch.id, { size: 32, name: ch.name });
      cell.append(av, el('span', '', ch.name));
      cell.addEventListener('click', () => {
        store.updateBot(bot.id, { avatar: ch.id });
        closePicker();
      });
      grid.append(cell);
    }
    pickerEl.append(grid);
    idWrap.append(pickerEl);
  });

  const startRename = () => {
    const bot = activeBot(state);
    if (!bot || renaming) return;
    renaming = true;
    let ime = false;
    const inp = el('input', 'input chat-rename-input');
    inp.type = 'text';
    inp.maxLength = 20;
    inp.value = bot.name || '';
    const finish = (save) => {
      if (!renaming) return;
      renaming = false;
      const v = inp.value.trim();
      inp.replaceWith(nameSpan);
      renameBtn.hidden = false;
      if (save && v.length >= 1 && v.length <= 20 && v !== bot.name) {
        store.renameBot(bot.id, v);
      }
    };
    inp.addEventListener('compositionstart', () => { ime = true; });
    inp.addEventListener('compositionend', () => { ime = false; });
    inp.addEventListener('keydown', (e) => {
      if (e.isComposing || ime) return;
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    inp.addEventListener('blur', () => finish(true));
    nameSpan.replaceWith(inp);
    renameBtn.hidden = true;
    inp.focus();
    inp.select();
  };
  renameBtn.addEventListener('click', startRename);

  const handleSendOrStop = () => {
    const bot = activeBot(state);
    if (!bot) return;
    const run = store.getActiveRunForBot?.(bot.id);
    if (run) {
      store.abortRun(run.id || run.runId);
      return;
    }
    const text = input.value.trim();
    if (!text) return;
    autoFollow = true;
    latestBtn.hidden = true;
    input.value = '';
    syncTextareaHeight();
    store.setDraft?.(bot.id, '');
    store.sendChat(bot.id, text);
  };

  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('input', () => {
    syncTextareaHeight();
    const bot = activeBot(state);
    if (bot) store.setDraft?.(bot.id, input.value);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !composing) {
      e.preventDefault();
      handleSendOrStop();
    }
  });
  sendBtn.addEventListener('click', handleSendOrStop);

  function renderTicks(userNodes) {
    ticksNav.replaceChildren();
    if (userNodes.length < 2) { ticksNav.hidden = true; return; }
    ticksNav.hidden = false;
    userNodes.forEach(({ node, text }, idx) => {
      const btn = el('button', 'chat-tick');
      btn.type = 'button';
      if (idx === activeTickIdx) btn.classList.add('is-active');
      const snippet = text.replace(/\s+/g, ' ').slice(0, 44) || `第 ${idx + 1} 轮`;
      btn.setAttribute('aria-label', snippet);
      let tip = null;
      const showTip = () => {
        if (tip) return;
        tip = el('div', 'chat-tick-preview', snippet);
        btn.append(tip);
      };
      const hideTip = () => { if (tip) { tip.remove(); tip = null; } };
      btn.addEventListener('mouseenter', showTip);
      btn.addEventListener('focus', showTip);
      btn.addEventListener('mouseleave', hideTip);
      btn.addEventListener('blur', hideTip);
      btn.addEventListener('click', () => {
        activeTickIdx = idx;
        autoFollow = false;
        latestBtn.hidden = false;
        node.scrollIntoView({ behavior: 'smooth', block: 'start' });
        ticksNav.querySelectorAll('.chat-tick').forEach((t, i) => t.classList.toggle('is-active', i === idx));
      });
      ticksNav.append(btn);
    });
  }

  function update(nextState) {
    state = nextState || store.getState();
    const bot = activeBot(state);
    if (!bot) {
      botInbox.setBot(null);
      nameSpan.textContent = '未选择 Bot';
      modelPill.textContent = '';
      listEl.replaceChildren(el('div', 'empty-state', '请在左侧选择一个 Bot 开始对话'));
      ticksNav.hidden = true;
      return;
    }

    if (bot.id !== lastBotId) {
      closePicker();
      renaming = false;
      lastBotId = bot.id;
      autoFollow = true;
      latestBtn.hidden = true;
      activeTickIdx = -1;
      input.value = store.getDraft?.(bot.id) || '';
      syncTextareaHeight();
    }
    botInbox.setBot(bot);

    avatarBtn.replaceChildren(avatarBridge.renderAvatarElement(bot.avatar || 'nova', { size: 32, name: bot.name }));
    if (!renaming) nameSpan.textContent = bot.name || bot.id;
    modelPill.textContent = bot.model || bot.provider || 'Studio';

    const messages = store.getBotMessages?.(bot.id) || [];
    const run = store.getActiveRunForBot?.(bot.id) || null;
    listEl.replaceChildren();
    const userNodes = [];

    if (!messages.length && !run) {
      listEl.append(el('div', 'empty-state', `与 ${bot.name || 'Bot'} 开始一段新对话`));
    } else {
      for (const msg of messages) {
        const isUser = msg.role === 'user';
        const row = el('article', `chat-msg ${isUser ? 'chat-msg--user' : 'chat-msg--assistant'}`);
        const text = String(msg.content ?? msg.text ?? '');
        if (isUser) {
          const bubble = el('div', 'chat-bubble', text);
          row.append(bubble);
          userNodes.push({ node: row, text });
        } else {
          const av = avatarBridge.renderAvatarElement(bot.avatar || 'nova', { size: 26, name: bot.name });
          const bubble = el('div', 'chat-bubble bs-markdown');
          bubble.append(renderMarkdownToFragment(text));
          row.append(av, bubble);
        }
        listEl.append(row);
      }
      if (run) {
        const row = el('article', 'chat-msg chat-msg--assistant');
        const av = avatarBridge.renderAvatarElement(bot.avatar || 'nova', { size: 26, name: bot.name, pose: 'thinking' });
        const bubble = el('div', 'chat-bubble');
        const streamText = String(run.accumulated ?? run.text ?? run.partialText ?? run.content ?? '');
        if (streamText) {
          const md = el('div', 'bs-markdown');
          md.append(renderMarkdownToFragment(streamText));
          bubble.append(md);
        }
        const bar = el('div', 'chat-stream-bar');
        const stopBtn = el('button', 'btn-danger', '停止生成');
        stopBtn.type = 'button';
        stopBtn.addEventListener('click', () => store.abortRun(run.id || run.runId));
        bar.append(el('span', 'status-dot status-dot--running'), el('span', '', '正在生成回复…'), stopBtn);
        bubble.append(bar);
        row.append(av, bubble);
        listEl.append(row);
      }
    }

    renderTicks(userNodes);
    sendBtn.classList.toggle('is-stop', Boolean(run));
    sendBtn.textContent = run ? '■' : '↑';
    sendBtn.setAttribute('aria-label', run ? '停止生成' : '发送');

    if (autoFollow) scrollToBottom(false);
  }

  update(state);

  return {
    update,
    destroy() {
      document.removeEventListener('click', onDocClick);
      closePicker();
      botInbox.destroy();
      container.replaceChildren();
    },
  };
}
