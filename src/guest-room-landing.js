'use strict';

const { createHash } = require('node:crypto');
const { cardPanelScript, cardPanelCss } = require('./guest-room-card-panel');
const { publicBrand, publicBrandCss } = require('./bot-studio-public-brand');

const css = `
  :root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif;--canvas:#f6f7f9;--surface:#fff;--text:#242733;--muted:#596170;--line:#e1e4ea;--focus:#285dc0;--button:#2456ae;--button-text:#fff;--message:#edf0f4;--own:#e8effb;--agent:#eef6f0;--avatar:#e8ecf1;--error:#a93236}
  @media(prefers-color-scheme:dark){:root{--canvas:#191c22;--surface:#22262e;--text:#f2f4f7;--muted:#b5bdcb;--line:#3b424f;--focus:#adc7ff;--button:#a8c3ff;--button-text:#151b28;--message:#2e343f;--own:#283a58;--agent:#273c32;--avatar:#394252;--error:#ffb2b8}}
  ${publicBrandCss}
  *{box-sizing:border-box}
  body{margin:0;background:var(--canvas);color:var(--text)}
  main{display:flex;flex-direction:column;width:min(100%,46rem);height:100vh;height:100dvh;margin:auto;border-inline:1px solid var(--line);background:var(--surface)}
  header,.content,.composer,.notice{padding-inline:clamp(1rem,4vw,1.8rem)}
  header{flex:none;padding-block:1rem .95rem;border-bottom:1px solid var(--line)}
  h1,h2,p{margin:0}
  h1{font-size:1.35rem;line-height:1.25;margin-top:.55rem;overflow-wrap:anywhere}
  h2{font-size:1.18rem}
  .member,.label,.notice,.speaker,.message-time{font-size:.84rem;color:var(--muted)}
  .member{margin-top:.25rem;overflow-wrap:anywhere}
  .tabs{display:flex;gap:.15rem;padding-inline:clamp(1rem,4vw,1.8rem);border-bottom:1px solid var(--line)}
  .tabs button{border:0;border-bottom:2px solid transparent;border-radius:0;padding-inline:.65rem;background:transparent;color:var(--muted)}
  .tabs button[aria-pressed=true]{border-bottom-color:var(--focus);color:var(--text);font-weight:650}
  .content{flex:1;min-height:0;overflow:auto;padding-block:1.15rem;overscroll-behavior:contain}
  .room-entry{max-width:25rem;margin:clamp(.35rem,5vh,2.75rem) auto}
  .join{padding:clamp(1rem,4vw,1.4rem);border:1px solid var(--line);border-radius:.65rem}
  .join p{margin-top:.35rem;font-size:.9rem;color:var(--muted);overflow-wrap:anywhere}
  .join label{display:block;margin:1rem 0 .35rem;font-weight:550;color:var(--text)}
  .join button{margin-top:.8rem;background:var(--bs-public-accent);border-color:var(--bs-public-accent)}
  .room-entry .notice{min-height:0;padding:.7rem .85rem;border-inline-start:2px solid var(--line);background:var(--canvas)}
  .room-entry .notice[data-error=true]{border-inline-start-color:var(--error)}
  .room-entry .join:not([hidden]) + .notice{margin-top:.75rem}
  .room-entry #retry-button{margin-top:.75rem}
  #room-notices:empty{display:none}
  input,textarea,button{font:inherit;border-radius:7px}
  input,textarea{width:100%;min-width:0;border:1px solid var(--line);background:var(--surface);color:var(--text);padding:.58rem .7rem}
  textarea{resize:vertical;max-height:10rem;min-height:2.65rem}
  button{min-height:2.65rem;padding:.42rem .95rem;border:1px solid var(--button);background:var(--button);color:var(--button-text);cursor:pointer;white-space:nowrap}
  button[aria-disabled=true]{background:var(--message);border-color:var(--line);color:var(--muted);cursor:default}
  :where(input,textarea,button,.content,.notice):focus-visible{outline:2px solid var(--focus);outline-offset:2px}
  .chat-log{list-style:none;padding:0;margin:0;display:grid;gap:.95rem}
  .message{display:flex;align-items:flex-end;gap:.55rem;min-width:0;max-width:min(93%,38rem)}
  .message[data-own=true]{justify-self:end;flex-direction:row-reverse}
  .avatar{display:grid;place-items:center;align-self:flex-start;flex:none;width:1.85rem;height:1.85rem;border-radius:6px;background:var(--avatar);font-size:.78rem;font-weight:650}
  .message[data-agent=true] .avatar,.message[data-agent=true] .text{background:var(--agent)}
  .message[data-own=true] .text{background:var(--own)}
  .bubble{min-width:0}
  .byline{display:flex;align-items:baseline;flex-wrap:wrap;gap:0 .55rem;margin-bottom:.22rem;overflow-wrap:anywhere}
  .message[data-own=true] .byline{justify-content:flex-end}
  .speaker{font-weight:650;color:var(--text)}
  .message-time{font-variant-numeric:tabular-nums}
  .text{padding:.52rem .72rem;border-radius:8px;background:var(--message);white-space:pre-wrap;overflow-wrap:anywhere;unicode-bidi:plaintext}
  .notice{min-height:1.5rem;padding-block:.24rem;overflow-wrap:anywhere}
  .notice[data-error=true]{color:var(--error)}
  .notice:empty{display:none}
  .composer{flex:none;display:flex;align-items:flex-end;gap:.55rem;margin:0;padding-block:.65rem max(.65rem,env(safe-area-inset-bottom));border-top:1px solid var(--line)}
  .field{flex:1;display:flex;min-width:0}
  .bots{display:grid;gap:.65rem;max-width:34rem}
  .bots label{display:grid;gap:.22rem;font-size:.86rem;color:var(--muted)}
  .bots select{width:100%;min-height:2.6rem;border:1px solid var(--line);border-radius:7px;padding:.35rem .7rem;background:var(--surface);color:var(--text);font:inherit}
  .bots button{width:fit-content}
  .bots h2{font-size:1rem}
  .bot-rows{margin:0;padding:0;list-style:none}
  .bot-rows li{display:flex;justify-content:space-between;align-items:center;gap:.5rem;padding:.3rem 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
  .bots .bot-plain{border-color:var(--line);background:transparent;color:var(--text)}
  .bot-form,.bot-pair{display:grid;gap:.5rem}
  .bot-pair-text{color:var(--muted);font-size:.85rem}
  .bot-pair-link{display:flex;gap:.45rem}
  .sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  [hidden]{display:none!important}
  @media(max-width:46rem){main{border:0}}
`;

const script = String.raw`
  const element = id => document.getElementById(id);
  const title = element('room-title');
  const status = element('room-status');
  const label = element('member-label');
  const entry = element('room-entry');
  const notices = element('room-notices');
  const joinForm = element('join-form');
  const nameInput = element('join-name');
  const joinButton = element('join-button');
  const retryButton = element('retry-button');
  const chat = element('room-chat');
  const scroll = element('room-content');
  const messages = element('room-messages');
  const empty = element('room-empty');
  const sendForm = element('send-form');
  const draft = element('message-draft');
  const sendButton = element('send-button');
  const tabs = element('room-tabs');
  const botsPane = element('room-bots');
  const cardPane = element('room-card-pane');
  const route = /^(.*)\/r\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(location.pathname);
  const invitePattern = /^#invite=([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})&token=([A-Za-z0-9_-]{43})$/;
  const invite = invitePattern.exec(location.hash);
  const pairFragment = /^#pair=[a-f0-9-]{36}&token=[A-Za-z0-9_-]{43}$/.test(location.hash);
  const storageKey = route && 'botstudio.room-redeem.' + route[2];
  const timeFormat = new Intl.DateTimeFormat('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23' });

  let member = null;
  let cursor;
  let lastSequence = 0;
  let pollTimer;
  let polling = false;
  let delay = 2000;
  let disconnected = false;
  let joining = false;
  let sending = false;
  let checking = false;
  let pendingJoin;
  let pendingMessage;
  let pane = 'chat';
  let cards;
  let room;
  let botBusy = false;
  let botLoading = false;
  let botFingerprint;
  let botPrompt = '';
  let botChoice = '';
  let pendingBot;
  let pairing;

  function announce(text, error = false) {
    if (status.textContent === text && String(error) === status.dataset.error) return;
    status.textContent = text;
    status.dataset.error = String(error);
  }

  function removePendingJoin() {
    pendingJoin = undefined;
    nameInput.readOnly = false;
    try { sessionStorage.removeItem(storageKey); } catch {}
  }

  function restorePendingJoin() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey));
      if (saved?.inviteId === invite[1] && typeof saved.displayName === 'string' &&
          /^[A-Za-z0-9_-]{43}$/.test(saved.sessionToken) && /^[a-f0-9-]{36}$/.test(saved.operationId)) {
        nameInput.value = saved.displayName;
        nameInput.readOnly = true;
        return saved;
      }
    } catch {}
    return undefined;
  }

  function savePendingJoin(attempt) {
    pendingJoin = attempt;
    try { sessionStorage.setItem(storageKey, JSON.stringify(attempt)); } catch {}
  }

  function randomToken() {
    return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=$/, '');
  }

  function operationId() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = bytes[6] & 15 | 64;
    bytes[8] = bytes[8] & 63 | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  async function request(action, input = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(route[1] + '/v1/rooms/' + action, {
        method:'POST', mode:'same-origin', credentials:'same-origin', cache:'no-store', redirect:'error',
        signal:controller.signal, headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify({ roomId:route[2], ...input })
      });
      if (!response.ok) {
        let code;
        try { code = (await response.json()).error; } catch {}
        throw Object.assign(new Error('Room request failed'), { status:response.status, code });
      }
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  function resetMessages() {
    cursor = undefined;
    lastSequence = 0;
    messages.replaceChildren();
    messages.parentElement.setAttribute('aria-live', 'off');
    empty.hidden = true;
  }

  function closeRoom() {
    member = null;
    room = null;
    cards?.clear();
    cards = undefined;
    pairing = undefined;
    pendingBot = undefined;
    botFingerprint = undefined;
    botPrompt = '';
    botChoice = '';
    clearTimeout(pollTimer);
    resetMessages();
    pendingMessage = undefined;
    draft.value = '';
    entry.hidden = false;
    entry.insertBefore(status, retryButton);
    joinForm.hidden = true;
    chat.hidden = true;
    sendForm.hidden = true;
    tabs.hidden = true;
    botsPane.hidden = true;
    botsPane.replaceChildren();
    cardPane.hidden = true;
    label.hidden = true;
    title.textContent = '聊天室';
    document.title = '聊天室 · Bot Studio';
  }

  function revokeAccess() {
    closeRoom();
    removePendingJoin();
    announce('房间权限已结束。请向房主索取新的邀请。', true);
    status.focus();
  }

  function enterRoom(result, focus) {
    if (result?.room?.id !== route[2] || typeof result.room.title !== 'string' ||
        typeof result?.member?.id !== 'string' || typeof result.member.displayName !== 'string' ||
        typeof result.member.permissions?.send !== 'boolean' || result.member.permissions.read !== true) {
      throw new Error('Invalid room response');
    }
    member = result.member;
    room = result.room;
    delay = 2000;
    disconnected = false;
    title.textContent = result.room.title;
    document.title = result.room.title + ' · Bot Studio';
    label.textContent = member.displayName + (member.permissions.send ? ' · 游客' : ' · 只读观众');
    label.hidden = false;
    notices.append(status);
    entry.hidden = true;
    joinForm.hidden = true;
    retryButton.hidden = true;
    tabs.hidden = false;
    tabs.querySelector('[data-pane=cards]').hidden = room.kind !== 'game';
    if (room.kind === 'game') {
      cards = createGuestCardPanel({ container:cardPane, request, roomId:room.id, member, operationId });
    }
    openPane('chat');
    removePendingJoin();
    if (location.hash) history.replaceState(null, '', location.pathname);
    announce('');
    if (focus) (member.permissions.send ? draft : scroll).focus();
    schedulePoll(0);
  }

  function make(tag, value, className) {
    const node = document.createElement(tag);
    if (value) node.textContent = value;
    if (className) node.className = className;
    return node;
  }

  function button(label, handler, className) {
    const node = make('button', label, className);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  }

  function openPane(next) {
    if (!member || (next === 'cards' && !cards)) return;
    pane = next;
    for (const tab of tabs.children) tab.setAttribute('aria-pressed', String(tab.dataset.pane === pane));
    chat.hidden = pane !== 'chat';
    botsPane.hidden = pane !== 'bots';
    cardPane.hidden = pane !== 'cards';
    sendForm.hidden = pane !== 'chat' || !member.permissions.send;
    if (pane === 'chat') scroll.scrollTop = scroll.scrollHeight;
    if (pane === 'bots') refreshBots();
    if (pane === 'cards') cards.refresh();
  }

  function labeled(label, control) {
    const node = make('label', label);
    node.append(control);
    return node;
  }

  async function botAction(command, input, complete) {
    if (botBusy || !member) return;
    const context = member;
    const key = JSON.stringify([command, input]);
    if (pendingBot?.key !== key) pendingBot = { key, operationId:operationId() };
    botBusy = true;
    botsPane.setAttribute('aria-busy', 'true');
    announce('');
    try {
      const result = await request(command, { ...input, operationId:pendingBot.operationId });
      if (member !== context) return;
      pendingBot = undefined;
      await complete(result);
    } catch (error) {
      if (member !== context) return;
      if (error.status === 401 || error.code === 'room_unavailable') revokeAccess();
      else announce('暂时无法完成 Bot 操作，请重试。', true);
    } finally {
      botBusy = false;
      botsPane.removeAttribute('aria-busy');
    }
  }

  function botViewVersion(bindings) {
    return JSON.stringify([bindings, pairing?.expiresAt ? pairing.expiresAt > Date.now() : null]);
  }

  function renderBots(bindings) {
    const focused = document.activeElement;
    const focusTag = botsPane.contains(focused) && focused.closest('.bot-form') ? focused.tagName.toLowerCase() : null;
    const draftSelection = focusTag === 'textarea'
      ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
    const heading = make('h2', '房间里的 Bot');
    const list = make('ul', '', 'bot-rows');
    const own = bindings.find(binding => binding.memberId === member.id);
    for (const binding of bindings) {
      const entry = make('li');
      entry.append(make('span', binding.displayName + (binding.id === own?.id ? ' · 你的 Bot' : '')));
      if (binding.id === own?.id) entry.append(button('断开', () => botAction('bots/revoke', { bindingId:binding.id }, async () => {
        pairing = undefined;
        await refreshBots(true);
        announce('Bot 已断开。');
      }), 'bot-plain'));
      list.append(entry);
    }
    const content = [heading, bindings.length ? list : make('p', '还没有连接 Bot。', 'bot-pair-text')];
    if (member.permissions.bindAgent && !own) {
      const pair = make('div', '', 'bot-pair');
      const valid = pairing?.expiresAt > Date.now();
      if (valid) {
        const link = make('input');
        link.readOnly = true;
        link.setAttribute('aria-label', 'Bot 连接链接');
        link.value = location.origin + location.pathname + '#pair=' + pairing.id + '&token=' + pairing.token;
        const row = make('div', '', 'bot-pair-link');
        row.append(link, button('复制链接', async () => {
          try { await navigator.clipboard.writeText(link.value); announce('链接已复制。'); }
          catch { link.focus(); link.select(); announce('请手动复制已选中的链接。', true); }
        }));
        const time = timeFormat.format(pairing.expiresAt);
        pair.append(make('p', '在 Bot Studio 桌面端打开「协作房间」→「连接 Bot 邀请」，粘贴链接。有效至 ' + time + '。', 'bot-pair-text'), row);
      } else {
        pair.append(button('生成 Bot 连接链接', () => {
          if (!pairing || pairing.expiresAt) pairing = { pairingId:operationId(), token:randomToken() };
          const attempt = pairing;
          botAction('bots/pair', attempt, result => {
            pairing = { ...attempt, ...result.pairing };
            botFingerprint = botViewVersion(bindings);
            renderBots(bindings);
            botsPane.querySelector('.bot-pair-link button')?.focus();
            announce('连接链接已生成。');
          });
        }, 'bot-plain'));
      }
      content.push(pair);
    }
    if (member.permissions.send && bindings.length) {
      const selection = make('select');
      for (const binding of bindings) selection.append(new Option(binding.displayName, binding.id));
      if (bindings.some(binding => binding.id === botChoice)) selection.value = botChoice;
      selection.addEventListener('change', () => { botChoice = selection.value; });
      const prompt = make('textarea');
      prompt.rows = 3;
      prompt.required = true;
      prompt.maxLength = 8192;
      prompt.value = botPrompt;
      prompt.addEventListener('input', () => { botPrompt = prompt.value; });
      const form = make('form', '', 'bot-form');
      const submit = make('button', '发送给 Bot');
      submit.type = 'submit';
      form.append(labeled('发给', selection), labeled('问题', prompt), submit);
      form.addEventListener('submit', event => {
        event.preventDefault();
        const value = prompt.value.trim();
        if (!value) return;
        if (new TextEncoder().encode(value).length > 8192) {
          announce('请缩短问题再发送。', true);
          return;
        }
        botAction('bots/request', { bindingId:selection.value, prompt:value }, () => {
          botPrompt = '';
          prompt.value = '';
          announce('已交给 Bot。回复会出现在房间消息中。');
          openPane('chat');
          scroll.focus();
          schedulePoll(0);
        });
      });
      content.push(make('h2', '请 Bot 回复'), form);
    }
    botsPane.replaceChildren(...content);
    if (focusTag) {
      const replacement = botsPane.querySelector('.bot-form')?.querySelector(focusTag);
      replacement?.focus({ preventScroll:true });
      if (draftSelection) replacement?.setSelectionRange(...draftSelection);
    }
  }

  async function refreshBots(force = false) {
    if (!member || botLoading || (botBusy && !force)) return;
    const context = member;
    botLoading = true;
    try {
      const result = await request('bots/list');
      if (member !== context || pane !== 'bots' || !Array.isArray(result.bindings)) return;
      const signature = botViewVersion(result.bindings);
      if (force || signature !== botFingerprint) {
        botFingerprint = signature;
        renderBots(result.bindings);
      }
    } catch (error) {
      if (member !== context) return;
      if (error.status === 401 || error.code === 'room_unavailable') revokeAccess();
      else if (pane === 'bots') {
        botFingerprint = undefined;
        const failure = make('p', '暂时无法读取 Bot。', 'bot-pair-text');
        failure.setAttribute('role', 'status');
        botsPane.replaceChildren(failure);
      }
    } finally {
      botLoading = false;
    }
  }

  function messageElement(event) {
    const who = event.actor.displayName;
    const own = event.actor.id === member.id;
    const agent = event.actor.type === 'agent' || event.actor.type === 'bot';
    const item = document.createElement('li');
    const avatar = document.createElement('span');
    const bubble = document.createElement('div');
    const byline = document.createElement('p');
    const speaker = document.createElement('span');
    const time = document.createElement('time');
    const text = document.createElement('p');
    const timestamp = new Date(event.createdAt);
    item.className = 'message';
    item.dataset.own = String(own);
    item.dataset.agent = String(agent);
    avatar.className = 'avatar';
    avatar.textContent = Array.from(who)[0] || '·';
    avatar.setAttribute('aria-hidden', 'true');
    bubble.className = 'bubble';
    byline.className = 'byline';
    speaker.className = 'speaker';
    const target = typeof event.promptFor?.displayName === 'string' ? ' → ' + event.promptFor.displayName : '';
    speaker.textContent = who + (agent ? ' · Bot' : own ? ' · 你' : '') + target;
    time.className = 'message-time';
    if (Number.isFinite(timestamp.getTime())) {
      time.dateTime = timestamp.toISOString();
      time.textContent = timeFormat.format(timestamp);
    }
    text.className = 'text';
    text.textContent = event.text;
    byline.append(speaker, time);
    bubble.append(byline, text);
    item.append(avatar, bubble);
    return item;
  }

  function appendEvents(events) {
    const nearEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 64;
    const batch = document.createDocumentFragment();
    for (const event of events) {
      if (!Number.isSafeInteger(event?.seq) || event.seq <= lastSequence) continue;
      if (event.type === 'message' && typeof event.actor?.displayName === 'string' &&
          typeof event.actor.id === 'string' && typeof event.text === 'string') batch.append(messageElement(event));
      lastSequence = event.seq;
    }
    messages.append(batch);
    if (nearEnd) scroll.scrollTop = scroll.scrollHeight;
  }

  function schedulePoll(wait) {
    clearTimeout(pollTimer);
    if (member && !document.hidden) pollTimer = setTimeout(poll, wait);
  }

  async function poll() {
    if (polling || !member || document.hidden) return;
    const context = member;
    polling = true;
    let next = 2000;
    try {
      const result = await request('events', { cursor, limit:50 });
      if (member !== context) return;
      if (!Array.isArray(result.events) || typeof result.cursor !== 'string') throw new Error('Invalid events');
      appendEvents(result.events);
      cursor = result.cursor;
      empty.hidden = messages.children.length > 0 || result.hasMore;
      if (result.hasMore) next = 120;
      else messages.parentElement.setAttribute('aria-live', 'polite');
      delay = 2000;
      if (disconnected && !pendingMessage) announce('');
      disconnected = false;
      if (pane === 'bots') refreshBots();
      if (pane === 'cards') cards?.refresh();
    } catch (error) {
      if (member !== context) return;
      if (error.status === 401 || error.code === 'room_unavailable') {
        revokeAccess();
      } else if (cursor && error.code === 'room_invalid_cursor') {
        resetMessages();
        next = 0;
      } else {
        next = delay = Math.min(30000, delay * 2);
        disconnected = true;
        if (!pendingMessage) announce('连接中断，正在尝试恢复。', true);
      }
    } finally {
      polling = false;
      schedulePoll(next);
    }
  }

  async function checkMembership() {
    if (checking) return;
    checking = true;
    retryButton.hidden = true;
    if (!member) announce('正在打开房间…');
    try {
      enterRoom(await request('details'), false);
    } catch (error) {
      if (error.status !== 401 && error.code !== 'room_unavailable') {
        announce('暂时无法打开房间，请重试。', true);
        retryButton.hidden = false;
      } else if (invite) {
        pendingJoin = restorePendingJoin();
        joinButton.textContent = pendingJoin ? '继续加入' : '加入房间';
        announce(pendingJoin ? '可以继续上次加入。' : '');
        joinForm.hidden = false;
      } else {
        announce(pairFragment ? '在 Bot Studio 桌面端打开「连接 Bot 邀请」，粘贴此链接。' : '请使用房主发送的邀请链接。');
      }
    } finally {
      checking = false;
    }
  }

  joinForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (joining) return;
    const displayName = nameInput.value.trim();
    if (!displayName) {
      announce('请输入显示名称。', true);
      nameInput.focus();
      return;
    }
    if (!pendingJoin) {
      savePendingJoin({ inviteId:invite[1], sessionToken:randomToken(), operationId:operationId(), displayName });
    }
    joining = true;
    nameInput.readOnly = true;
    joinButton.setAttribute('aria-disabled', 'true');
    joinButton.textContent = '正在加入…';
    announce('');
    try {
      await request('redeem', { ...pendingJoin, token:invite[2] });
      const membership = await request('details');
      enterRoom(membership, true);
    } catch (error) {
      if (error.code === 'room_invite_unavailable') {
        removePendingJoin();
        joinForm.hidden = true;
        announce('此邀请已失效。请向房主索取新的邀请。', true);
        status.focus();
      } else if (error.status === 400 || error.status === 409) {
        removePendingJoin();
        announce('无法使用这次加入请求，请重新填写名称后重试。', true);
        nameInput.focus();
      } else if (error.status === 401) {
        announce('请允许此网站保存房间会话后重试。', true);
      } else {
        announce('加入结果暂未确认，请重试。', true);
      }
    } finally {
      joining = false;
      joinButton.removeAttribute('aria-disabled');
      joinButton.textContent = pendingJoin ? '重试加入' : '加入房间';
    }
  });

  sendForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (sending || !member?.permissions.send) return;
    const context = member;
    const text = draft.value.trim();
    if (!text) return;
    if (new TextEncoder().encode(text).length > 16384) {
      announce('这条消息太长，可以分几次发。', true);
      draft.focus();
      return;
    }
    if (pendingMessage?.text !== text) pendingMessage = { text, operationId:operationId() };
    sending = true;
    sendButton.setAttribute('aria-disabled', 'true');
    sendButton.textContent = '发送中…';
    draft.readOnly = true;
    try {
      await request('send', pendingMessage);
      if (member !== context) return;
      pendingMessage = undefined;
      draft.value = '';
      announce('');
      schedulePoll(0);
    } catch (error) {
      if (member !== context) return;
      if (error.status === 401 || error.code === 'room_unavailable') revokeAccess();
      else if (error.code === 'room_permission_denied') {
        sendForm.hidden = true;
        announce('你现在可以阅读房间消息。', true);
        status.focus();
      } else {
        if (error.status === 400 || error.status === 409) pendingMessage = undefined;
        announce('发送未确认。你可以重试。', true);
      }
    } finally {
      sending = false;
      sendButton.removeAttribute('aria-disabled');
      sendButton.textContent = pendingMessage ? '重试发送' : '发送';
      draft.readOnly = false;
    }
  });

  draft.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    sendForm.requestSubmit();
  });
  draft.addEventListener('input', () => {
    if (pendingMessage && draft.value.trim() !== pendingMessage.text) sendButton.textContent = '发送';
  });
  retryButton.addEventListener('click', checkMembership);
  for (const tab of tabs.children) tab.addEventListener('click', () => openPane(tab.dataset.pane));
  addEventListener('online', () => schedulePoll(0));
  addEventListener('hashchange', () => { if (route && invitePattern.test(location.hash)) location.reload(); });
  document.addEventListener('visibilitychange', () => schedulePoll(0));
  addEventListener('pageshow', event => {
    if (event.persisted) {
      closeRoom();
      checkMembership();
    }
  });
  if (route) checkMembership();
  else announce('请使用房主发送的邀请链接。');
`;

const cspHash = value => "'sha256-" + createHash('sha256').update(value).digest('base64') + "'";
const styles = css + cardPanelCss;
const clientScript = cardPanelScript + script;
const markup = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">
<title>聊天室 · Bot Studio</title><style>${styles}</style></head>
<body><main>
<header>${publicBrand}<h1 id="room-title">聊天室</h1><p class="member" id="member-label" hidden></p></header>
<nav id="room-tabs" class="tabs" aria-label="房间面板" hidden><button type="button" data-pane="chat">消息</button><button type="button" data-pane="bots">Bot</button><button type="button" data-pane="cards" hidden>牌桌</button></nav>
<div class="content" id="room-content" tabindex="0" aria-label="房间内容">
<div class="room-entry" id="room-entry">
<form class="join" id="join-form" hidden>
<h2>以游客身份加入</h2>
<p id="join-guide">填一个名称，房间里的其他成员会用它认出你。</p>
<label class="label" for="join-name">显示名称</label>
<input id="join-name" type="text" autocomplete="nickname" maxlength="80" aria-describedby="join-guide" required>
<button type="submit" id="join-button">加入房间</button>
</form>
<p class="notice" id="room-status" role="status" aria-atomic="true" tabindex="-1"></p>
<button type="button" id="retry-button" hidden>重新载入</button>
</div>
<div id="room-chat" hidden>
<div role="log" aria-label="聊天消息" aria-live="off"><ol class="chat-log" id="room-messages"></ol></div>
<p id="room-empty" class="label" hidden>还没有消息</p>
</div>
<section id="room-bots" class="bots" hidden></section>
<section id="room-card-pane" hidden></section>
<noscript>开启 JavaScript 后可以加入房间。</noscript>
</div>
<div id="room-notices"></div>
<form class="composer" id="send-form" hidden><div class="field"><label class="sr-only" for="message-draft">消息</label>
<textarea id="message-draft" placeholder="输入消息" rows="1" maxlength="16384" required></textarea></div>
<button type="submit" id="send-button">发送</button>
</form>
</main><script>${clientScript}</script></body></html>`;
const policy = `default-src 'none'; script-src ${cspHash(clientScript)}; style-src ${cspHash(styles)}; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

function serveGuestRoomLanding(req, res) {
  res.writeHead(200, { 'Content-Type':'text/html; charset=utf-8', 'Content-Length':Buffer.byteLength(markup),
    'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer',
    'X-Robots-Tag':'noindex, nofollow, noarchive', 'X-Frame-Options':'DENY', 'Cross-Origin-Resource-Policy':'same-origin',
    'Content-Security-Policy':policy, Connection:'close' });
  res.end(req.method === 'HEAD' ? undefined : markup);
}

module.exports = { serveGuestRoomLanding };
