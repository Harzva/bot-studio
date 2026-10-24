(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const english = /^en\b/i.test(navigator.language || '');
  const tr = (zh, en) => english ? en : zh;
  const S = { device: null, csrf: '', bots: [], botId: '', messages: [], requests: [], timer: null,
    generation: 0, reading: false, sending: false, pending: {}, reviewed: [], cache: new Map(), failures: 0 };
  const STORAGE = 'openbot.mobile.v1.';
  let pairingToken = new URLSearchParams(location.hash.slice(1)).get('pair') || '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(pairingToken)) pairingToken = '';
  if (location.hash) history.replaceState(null, '', location.pathname);
  const controllers = new Set();
  function text(id, value) { $(id).textContent = value || ''; }
  function show(id) { for (const name of ['pairing-view', 'connected-view', 'chat-view']) $(name).hidden = name !== id; }
  function safeRead(key, fallback) { try { return JSON.parse(localStorage.getItem(STORAGE + key)) ?? fallback; } catch (_) { return fallback; } }
  function save(key, value) { localStorage.setItem(STORAGE + key, JSON.stringify(value)); }
  function clearPrivate() {
    S.generation++; S.device = null; S.csrf = ''; S.botId = ''; S.bots = []; S.messages = []; S.requests = []; S.pending = {}; S.reviewed = []; S.cache.clear();
    for (const controller of controllers) controller.abort();
    clearTimeout(S.timer); $('chat-input').value = ''; $('chat-messages').replaceChildren(); $('bot-list').replaceChildren();
    try { for (const key of Object.keys(localStorage)) if (key.startsWith(STORAGE)) localStorage.removeItem(key); } catch (_) {}
  }
  function revoked() {
    clearPrivate(); show('pairing-view'); $('pair-connect').disabled = !pairingToken;
    text('pair-status', tr('连接已失效，请回到电脑重新扫码。', 'This connection expired. Scan a new code on your computer.'));
    $('network-error').hidden = true;
  }
  async function raw(route, method = 'GET', body) {
    const controller = new AbortController(); controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch('/api/mobile' + route, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', ...(S.csrf ? { 'X-OpenBot-CSRF': S.csrf } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const value = await response.json();
      if (!response.ok || value.ok === false) throw Object.assign(new Error('request failed'), { status: response.status, code: value.error?.code || value.code, uncertain: response.status >= 500 });
      return value;
    } catch (error) { if (!error.status) error.uncertain = true; throw error; }
    finally { clearTimeout(timeout); controllers.delete(controller); }
  }
  async function read(route) {
    try { return await raw(route); }
    catch (error) {
      if (error.status !== 401) throw error;
      // A failed data read is not proof that the durable browser login expired.
      // Only an authenticated session check may clear local private state.
      try { const session = await raw('/session'); S.csrf = session.csrf; }
      catch (check) { if (check.status === 401 || check.status === 403) revoked(); throw check; }
      return raw(route);
    }
  }
  function networkError(error) {
    if (!S.device) return;
    $('network-error').hidden = false;
    const label = $('network-error').querySelector('[data-network-message]');
    if (label) label.textContent = tr('连接暂时中断，正在恢复。已发送的消息不会重复提交。', 'Connection interrupted. Reconnecting without sending your message again.');
    if (error?.status === 403) text('chat-status', tr('当前 Bot 访问被拒绝，请在电脑检查设备授权。', 'Access was denied. Check device permissions on your computer.'));
  }
  function schedule() {
    clearTimeout(S.timer);
    if (!document.hidden && S.device) S.timer = setTimeout(refresh, Math.min(15000, 1500 * 2 ** Math.min(S.failures, 4)));
  }
  const active = request => ['reserved', 'accepted', 'queued', 'running', 'superseding', 'canceling'].includes(request.status);
  function draftKey() { return 'draft.' + S.device.id + '.' + S.botId; }
  function saveDraft() { if (S.device && S.botId) { try { save(draftKey(), $('chat-input').value.slice(0, 6000)); } catch (_) {} } }
  function persistPending() { if (S.device) save('pending.' + S.device.id, S.pending); }
  function renderBots() {
    const query = $('bot-search').value.trim().toLowerCase();
    $('bot-list').replaceChildren();
    for (const bot of S.bots.filter(bot => bot.name.toLowerCase().includes(query))) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'bot-list-item';
      const name = document.createElement('span'); name.className = 'bot-list-name'; name.textContent = bot.name;
      const detail = document.createElement('span'); detail.className = 'bot-list-meta'; detail.textContent = bot.canSend === false ? tr('查看历史 · 交办请使用电脑', 'History · send from your computer') : tr('继续对话', 'Continue conversation');
      button.append(name, detail); button.addEventListener('click', () => openBot(bot.id)); $('bot-list').append(button);
    }
    if (!$('bot-list').children.length) { const p = document.createElement('p'); p.textContent = tr('没有可显示的 Bot。请检查搜索或电脑上的授权范围。', 'No Bots to show. Check your search or device permissions.'); $('bot-list').append(p); }
  }
  function renderChat() {
    const el = $('chat-messages'), nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
    const signature = JSON.stringify([S.messages, S.requests.map(r => [r.requestId, r.status, r.progress])]);
    if (el.dataset.signature !== signature) {
      el.dataset.signature = signature; el.replaceChildren();
      for (const message of S.messages) {
        const row = document.createElement('div'); row.className = 'chat-message chat-message--' + (message.role === 'user' ? 'user' : 'bot');
        row.textContent = message.text || tr('此消息包含附件，请在电脑查看。', 'This message contains an attachment. View it on your computer.'); el.append(row);
      }
      for (const request of S.requests.filter(r => active(r) && r.progress)) {
        const row = document.createElement('div'); row.className = 'chat-message chat-message--bot'; row.textContent = request.progress; el.append(row);
      }
      if (!el.children.length) { const empty = document.createElement('p'); empty.className = 'chat-empty'; empty.textContent = tr('从这里开始对话，消息也会保存在电脑上。', 'Start a conversation here. Messages are also saved on your computer.'); el.append(empty); }
      if (nearEnd) el.scrollTop = el.scrollHeight;
    }
    const current = S.requests.findLast(r => active(r));
    const uncertain = S.pending[S.botId] || S.requests.findLast(r => r.status === 'unconfirmed' && !S.reviewed.includes(r.requestId));
    const last = S.requests.at(-1);
    const bot = S.bots.find(b => b.id === S.botId);
    $('chat-stop').hidden = !current;
    $('chat-review').hidden = !uncertain || !!current;
    $('chat-send').disabled = S.sending || !!current || !!uncertain || bot?.canSend === false;
    $('chat-input').disabled = bot?.canSend === false;
    text('chat-status', current ? tr('正在处理 · 需要权限时请在电脑确认', 'Working · approve permission requests on your computer') : uncertain ?
      tr('发送结果尚未确认。请核对当前会话；不会自动重发。', 'Delivery is not confirmed. Check this conversation; it will not be resent automatically.') :
      bot?.canSend === false ? tr('此 Bot 请在电脑上交办。', 'Send tasks to this Bot from your computer.') :
      last?.status === 'canceled' ? tr('已停止', 'Stopped') : ['failed', 'blocked', 'interrupted'].includes(last?.status) ? tr('本次任务未完成，请在电脑查看。', 'This task did not complete. Check it on your computer.') : tr('与电脑使用同一段对话', 'The same conversation as your computer'));
  }
  async function refresh() {
    if (S.reading || !S.device || document.hidden) { schedule(); return; }
    const generation = S.generation, botId = S.botId; S.reading = true;
    try {
      const list = await read('/bots');
      if (generation !== S.generation) return;
      S.bots = list.bots; renderBots();
      if (botId) {
        const data = await read('/bots/' + encodeURIComponent(botId) + '/history');
        if (generation !== S.generation || botId !== S.botId) return;
        S.messages = data.messages; S.requests = data.requests;
        S.cache.delete(botId); S.cache.set(botId, { at: Date.now(), messages: data.messages });
        while (S.cache.size > 3) S.cache.delete(S.cache.keys().next().value);
        const pending = S.pending[botId];
        if (pending) {
          const receipt = data.requests.find(r => r.requestId === pending);
          if (receipt && receipt.status !== 'unconfirmed') { delete S.pending[botId]; persistPending(); }
        }
        renderChat();
      }
      S.failures = 0; $('network-error').hidden = true;
    } catch (error) { if (generation === S.generation) { S.failures++; networkError(error); } }
    finally { S.reading = false; schedule(); }
  }
  function openBot(botId) {
    saveDraft(); S.generation++; S.botId = botId; S.requests = [];
    // Cached display is bounded and every navigation still checks the server.
    const cached = S.cache.get(botId); S.messages = cached && Date.now() - cached.at < 300000 ? cached.messages : [];
    text('chat-bot-name', S.bots.find(b => b.id === botId)?.name || 'Bot');
    $('chat-input').value = safeRead(draftKey(), ''); $('chat-messages').dataset.signature = ''; show('chat-view'); renderChat(); void refresh();
  }
  async function connected(session) {
    S.device = session.device; S.csrf = session.csrf; S.pending = safeRead('pending.' + S.device.id, {});
    if (!S.pending || typeof S.pending !== 'object' || Array.isArray(S.pending)) S.pending = {};
    S.reviewed = safeRead('reviewed.' + S.device.id, []); if (!Array.isArray(S.reviewed)) S.reviewed = [];
    show('connected-view'); pairingToken = ''; text('pair-status', ''); await refresh();
  }
  $('pair-connect').addEventListener('click', async () => {
    if (!pairingToken) return;
    $('pair-connect').disabled = true;
    try { await connected(await raw('/pair', 'POST', { token: pairingToken, deviceName: $('pair-device-name').value.trim() || tr('我的手机', 'My phone') })); }
    catch (_) { text('pair-status', tr('未能连接。请检查网络，或在电脑生成新的二维码。', 'Could not connect. Check the network or create a new code on your computer.')); }
    finally { $('pair-connect').disabled = !pairingToken; }
  });
  $('chat-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!S.device || S.sending || $('chat-send').disabled) return;
    const value = $('chat-input').value; if (!value.trim() || value.length > 6000) return;
    const botId = S.botId, generation = S.generation, requestId = 'r_' + crypto.randomUUID().replaceAll('-', '');
    // Persist the request identity before any network side effect. On reload,
    // only read the existing receipt; never manufacture a new retry identity.
    try { S.pending[botId] = requestId; persistPending(); saveDraft(); }
    catch (_) { delete S.pending[botId]; text('chat-status', tr('浏览器无法保存发送记录，消息尚未发送。', 'The browser could not save the request record. Nothing was sent.')); return; }
    S.sending = true; renderChat();
    try {
      const result = await raw('/requests', 'POST', { botId, requestId, text: value });
      if (generation !== S.generation) return;
      if (result.request.status !== 'unconfirmed') { delete S.pending[botId]; persistPending(); $('chat-input').value = ''; saveDraft(); }
    } catch (error) {
      if (generation !== S.generation) return;
      if (!error.uncertain && [400, 401, 403, 409, 413, 429].includes(error.status)) {
        delete S.pending[botId]; persistPending();
        if (error.status === 401) { try { await read('/session'); } catch (_) {} }
        text('chat-status', error.code === 'MOBILE_BOT_BUSY' ? tr('Bot 正忙，请先处理原任务。', 'This Bot is busy. Check the current task first.') : tr('未接受这条消息，请检查连接与权限。', 'This message was not accepted. Check the connection and permissions.'));
      } else networkError(error);
    } finally { S.sending = false; renderChat(); void refresh(); }
  });
  $('chat-stop').addEventListener('click', async () => {
    const request = S.requests.findLast(r => active(r)); if (!request) return;
    $('chat-stop').disabled = true;
    try { await raw('/requests/' + request.requestId + '/cancel', 'POST', { botId: request.botId }); await refresh(); }
    catch (error) { networkError(error); }
    finally { $('chat-stop').disabled = false; }
  });
  $('chat-review').addEventListener('click', async () => {
    const botId = S.botId, generation = S.generation;
    const requestId = S.pending[botId] || S.requests.findLast(r => r.status === 'unconfirmed' && !S.reviewed.includes(r.requestId))?.requestId;
    if (!requestId) return;
    $('chat-review').disabled = true;
    try {
      try {
        const result = await read('/requests/' + requestId + '?botId=' + encodeURIComponent(botId));
        if (generation !== S.generation) return;
        if (active(result.request)) { await refresh(); return; }
      } catch (error) { if (error.status !== 404) throw error; }
      if (generation !== S.generation) return;
      if (!window.confirm(tr('请先在电脑核查原任务是否已执行。确认后仅解除发送限制，不会重新发送原消息。继续？', 'First check the original task on your computer. Continue only after reviewing it. This unlocks the input and does not resend the message. Continue?'))) return;
      delete S.pending[botId]; S.reviewed = [...S.reviewed.filter(id => id !== requestId), requestId].slice(-100);
      persistPending(); save('reviewed.' + S.device.id, S.reviewed); renderChat();
    } catch (error) { networkError(error); }
    finally { $('chat-review').disabled = false; }
  });
  $('bot-search').addEventListener('input', renderBots);
  $('chat-input').addEventListener('input', saveDraft);
  $('chat-back').addEventListener('click', () => { saveDraft(); S.generation++; S.botId = ''; show('connected-view'); void refresh(); });
  $('reconnect-button').addEventListener('click', () => { S.failures = 0; void refresh(); });
  $('logout').addEventListener('click', async () => {
    try { await raw('/logout', 'POST', {}); clearPrivate(); show('pairing-view'); text('pair-status', tr('已退出。再次使用请在电脑扫码。', 'Signed out. Scan a new code on your computer to reconnect.')); }
    catch (error) { networkError(error); }
  });
  function suspend() { saveDraft(); clearTimeout(S.timer); }
  function resume() { if (!document.hidden) { S.failures = 0; void refresh(); } }
  window.addEventListener('pagehide', suspend); window.addEventListener('pageshow', resume);
  window.addEventListener('online', resume); window.addEventListener('offline', () => networkError());
  document.addEventListener('visibilitychange', () => document.hidden ? suspend() : resume());
  document.querySelectorAll('[data-i18n-text-zh]').forEach(el => { el.textContent = el.getAttribute(english ? 'data-i18n-text-en' : 'data-i18n-text-zh'); });
  for (const attribute of ['placeholder', 'aria-label']) document.querySelectorAll('[data-i18n-' + attribute + '-zh]').forEach(el => {
    el.setAttribute(attribute, el.getAttribute('data-i18n-' + attribute + (english ? '-en' : '-zh')));
  });
  document.documentElement.lang = english ? 'en' : 'zh-CN';
  show('pairing-view'); $('pair-connect').disabled = !pairingToken;
  if (pairingToken) text('pair-status', tr('确认后连接电脑允许的 Bot。', 'Connect to the Bots authorized by your computer.'));
  else raw('/session').then(connected).catch(error => {
    text('pair-status', error.status === 401
      ? tr('在电脑的“手机网页”中生成二维码，再用手机相机扫描。', 'Create a code in Mobile web on your computer, then scan it with your phone.')
      : tr('无法连接电脑，请检查局域网与 OpenBot 是否开启。', 'Could not reach your computer. Check the local network and OpenBot.'));
  });
})();
