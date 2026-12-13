(function (root) {
  'use strict';

  const doc = root.document;
  let active;
  const text = (value, fallback = '') => typeof value === 'string' ? value : fallback;

  function node(tag, content, className) {
    const element = doc.createElement(tag);
    if (content) element.textContent = content;
    if (className) element.className = className;
    return element;
  }

  function action(label, handler, primary = false) {
    const button = node('button', label, primary ? 'og-room-primary' : '');
    button.type = 'button';
    button.addEventListener('click', handler);
    return button;
  }

  function field(label, element) {
    const wrapper = node('label', '', 'og-room-field');
    wrapper.append(node('span', label), element);
    return wrapper;
  }

  function select(options, placeholder) {
    const control = node('select');
    if (placeholder) control.append(new Option(placeholder, ''));
    for (const [value, label] of options) control.append(new Option(label, value));
    return control;
  }

  function input(name, maxLength, type = 'text') {
    const element = node('input');
    element.name = name;
    element.type = type;
    element.maxLength = maxLength;
    element.required = true;
    element.autocomplete = 'off';
    return element;
  }

  function form(children, submit, onSubmit) {
    const element = node('form', '', 'og-room-form');
    const button = node('button', submit, 'og-room-primary');
    button.type = 'submit';
    element.append(...children, button);
    element.addEventListener('submit', event => {
      event.preventDefault();
      onSubmit(element);
    });
    return element;
  }

  function status(s, notice, error = false) {
    s.notice.textContent = notice;
    s.notice.dataset.error = String(error);
  }

  function showError(s, failure) {
    status(s, failure.message || s.t('暂时无法完成，请重试。', 'Try again in a moment.'), true);
  }

  async function call(s, command, value = {}) {
    let result;
    try {
      result = await s.bridge.guestRoom(command, value);
    } catch {
      throw new Error(s.t('暂时无法连接房间服务，请重试。', 'The room service is temporarily unreachable. Try again.'));
    }
    if (!result?.ok) {
      const message = text(result?.error);
      throw Object.assign(new Error(message), { code:result?.code });
    }
    return result;
  }

  function live(s, view) {
    return active === s && s.dialog.open && (!view || view === s.view);
  }

  async function perform(s, command, input, onSuccess) {
    if (!live(s) || s.pending) return;
    const attemptKey = JSON.stringify([command, input]);
    const operationId = s.attempts.get(attemptKey) || crypto.randomUUID();
    s.attempts.set(attemptKey, operationId);
    if (s.attempts.size > 24) s.attempts.delete(s.attempts.keys().next().value);
    s.pending = true;
    s.dialog.setAttribute('aria-busy', 'true');
    status(s, s.t('处理中…', 'Working…'));
    try {
      const result = await call(s, command, { ...input, operationId });
      if (!live(s)) return;
      s.attempts.delete(attemptKey);
      status(s, '');
      await onSuccess(result);
    } catch (error) {
      if (live(s)) showError(s, error);
    } finally {
      s.pending = false;
      s.dialog.removeAttribute('aria-busy');
    }
  }

  function restoreFocus(s) {
    const opener = s.opener?.isConnected ? s.opener : doc.getElementById(s.opener?.id || '');
    if (opener?.getClientRects().length) opener.focus({ preventScroll:true });
  }

  function roomKind(s, kind) {
    return kind === 'game' ? s.t('棋牌', 'Card room') : s.t('聊天', 'Chat');
  }

  function renderRooms(s) {
    const selection = doc.activeElement?.dataset.roomId;
    const list = s.rooms.map(room => {
      const button = action(room.title, () => openRoom(s, room.id, true));
      button.dataset.roomId = room.id;
      button.classList.add('og-room-list-button');
      button.append(node('span', roomKind(s, room.kind)));
      if (s.view?.room.id === room.id) button.setAttribute('aria-current', 'true');
      return button;
    });
    s.roomList.replaceChildren(...list);
    if (selection) list.find(button => button.dataset.roomId === selection)?.focus({ preventScroll:true });
    s.roomList.hidden = !list.length;
    s.create.hidden = !s.canUse;
    s.pair.hidden = !s.canUse;
  }

  function buildSidebar(s) {
    const title = input('title', 120);
    const kind = select([['chat', s.t('聊天', 'Chat')]]);
    kind.name = 'room-kind';
    s.kindSelect = kind;
    s.kindField = field(s.t('房间类型', 'Room type'), kind);
    s.kindField.hidden = true;
    const creation = form([field(s.t('房间名称', 'Room name'), title), s.kindField], s.t('创建', 'Create'), () => {
      const name = title.value.trim();
      if (!name) return;
      perform(s, 'create', { title:name, kind:kind.value }, async result => {
        s.rooms = [result.room, ...s.rooms.filter(room => room.id !== result.room.id)];
        title.value = '';
        s.create.open = false;
        renderRooms(s);
        await openRoom(s, result.room.id, true, true);
      });
    });
    s.create = node('details', '', 'og-room-new');
    s.create.append(node('summary', s.t('新建房间', 'New room')), creation);
    s.pair = action(s.t('连接 Bot 邀请…', 'Connect a Bot invitation…'), () => openPair(s));
    s.pair.classList.add('og-room-pair');
    s.roomList = node('nav', '', 'og-room-list');
    s.roomList.setAttribute('aria-label', s.t('我的房间', 'My rooms'));
    s.sidebar.append(s.roomList, s.create, s.pair);
  }

  function roomNotice(s, message, button) {
    s.workspace.replaceChildren(node('p', message, 'og-room-muted'), ...(button ? [button] : []));
  }

  async function reload(s) {
    status(s, s.t('正在读取房间…', 'Loading rooms…'));
    try {
      const capability = await call(s, 'capability');
      if (!live(s)) return;
      s.games = capability.games === true;
      s.canUse = capability.available === true && capability.signedIn === true;
      s.sidebar.hidden = !s.canUse;
      s.body.classList.toggle('og-room-body-single', !s.canUse);
      if (!s.canUse) {
        s.rooms = [];
        s.view = null;
        renderRooms(s);
        const signIn = capability.available && s.onOpenAccount
          ? action(s.t('登录 Bot Studio', 'Sign in to Bot Studio'), () => s.onOpenAccount(signIn), true) : null;
        roomNotice(s, capability.available ? s.t('登录后即可创建房间或连接自己的 Bot。', 'Sign in to create a room or connect your Bot.')
          : s.t('当前账户服务尚未开放协作房间。', 'Collaboration rooms are unavailable on this account service.'), signIn);
        status(s, '');
        return;
      }
      const owned = await call(s, 'owned');
      if (!live(s)) return;
      s.kindField.hidden = !s.games;
      s.kindSelect.replaceChildren(new Option(s.t('聊天', 'Chat'), 'chat'));
      if (s.games) s.kindSelect.append(new Option(s.t('棋牌', 'Card room'), 'game'));
      s.rooms = owned.rooms;
      renderRooms(s);
      status(s, '');
      const selected = s.rooms.find(room => room.id === s.view?.room.id) || s.rooms[0];
      if (selected) await openRoom(s, selected.id);
      else roomNotice(s, s.t('创建第一个房间，或连接好友发来的 Bot 邀请。', 'Create a room or connect a Bot with an invitation.'));
    } catch (error) {
      if (!live(s)) return;
      showError(s, error);
      roomNotice(s, s.t('暂时无法读取房间。', 'Could not load rooms.'), action(s.t('重新加载', 'Reload'), () => reload(s)));
    }
  }

  async function openRoom(s, roomId, focus = false, afterCreate = false) {
    if (!live(s) || s.pending && !afterCreate) return;
    const sequence = ++s.selection;
    try {
      const details = await call(s, 'details', { roomId });
      if (!live(s) || sequence !== s.selection) return;
      s.view = { ...details, tab:'chat', last:0, links:s.links.get(roomId) || [] };
      s.links.set(roomId, s.view.links);
      s.confirmation.hidden = true;
      renderRooms(s);
      renderRoom(s, focus);
      status(s, '');
      poll(s, s.view);
    } catch (error) {
      if (live(s) && sequence === s.selection) {
        showError(s, error);
        if (afterCreate) Array.from(s.roomList.children).find(button => button.dataset.roomId === roomId)?.focus();
      }
    }
  }

  function renderRoom(s, focus) {
    const v = s.view;
    const title = node('h3', v.room.title, 'og-room-title');
    title.tabIndex = -1;
    const tabs = node('div', '', 'og-room-tabs');
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', s.t('房间面板', 'Room panels'));
    const items = [['chat', s.t('消息', 'Messages')], ['invite', s.t('成员和邀请', 'Members and invitations')], ['bots', s.t('Bot', 'Bots')]];
    if (v.room.kind === 'game' && s.games) items.push(['game', s.t('牌桌', 'Table')]);
    for (const [id, title] of items) {
      const button = action(title, () => openTab(s, v, id));
      button.dataset.tab = id;
      tabs.append(button);
    }

    v.chat = node('div', '', 'og-room-chat');
    v.log = node('ol', '', 'og-room-log');
    const scroll = node('div', '', 'og-room-scroll');
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'log');
    scroll.setAttribute('aria-live', 'off');
    scroll.setAttribute('aria-label', s.t('房间消息', 'Room messages'));
    v.empty = node('p', s.t('还没有消息。', 'No messages yet.'), 'og-room-muted');
    v.empty.hidden = true;
    scroll.append(v.log, v.empty);
    v.scroll = scroll;
    v.chat.append(scroll);

    if (v.member.permissions?.send) {
      const draft = node('textarea');
      draft.rows = 2;
      draft.required = true;
      draft.maxLength = 16384;
      const label = s.t('房间消息', 'Message to room');
      draft.setAttribute('aria-label', label);
      draft.placeholder = s.t('输入消息', 'Write a message');
      const composer = form([draft], s.t('发送', 'Send'), () => {
        const value = draft.value.trim();
        if (!value) return;
        if (new TextEncoder().encode(value).length > 16384) {
          status(s, s.t('这条消息太长，可以分几次发。', 'Split this message into smaller parts.'), true);
          return;
        }
        perform(s, 'send', { roomId:v.room.id, text:value }, async () => {
          if (draft.value.trim() === value) draft.value = '';
          await poll(s, v);
        });
      });
      composer.classList.add('og-room-composer');
      draft.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        composer.requestSubmit();
      });
      v.chat.append(composer);
    }

    v.inspector = node('div', '', 'og-room-inspector');
    v.tabs = tabs;
    s.workspace.replaceChildren(title, tabs, v.chat, v.inspector);
    openTab(s, v, v.tab, true);
    if (focus) title.focus({ preventScroll:true });
  }

  async function openTab(s, v, tab, initial = false) {
    if (!live(s, v) || s.pending && !initial) return;
    v.tab = tab;
    s.confirmation.hidden = true;
    for (const button of v.tabs.children) button.setAttribute('aria-pressed', String(button.dataset.tab === tab));
    v.chat.hidden = tab !== 'chat';
    v.inspector.hidden = tab === 'chat';
    if (tab === 'chat') return;
    v.inspector.replaceChildren(node('p', s.t('正在读取…', 'Loading…'), 'og-room-muted'));
    try {
      if (tab === 'invite') {
        Object.assign(v, await call(s, 'details', { roomId:v.room.id }));
        if (live(s, v) && v.tab === tab) renderInvites(s, v);
      } else if (tab === 'bots') {
        await refreshBots(s, v);
      } else if (tab === 'game') {
        const result = await call(s, 'game/view', { roomId:v.room.id });
        if (live(s, v) && v.tab === tab) renderGame(s, v, result.game);
      }
    } catch (error) {
      if (live(s, v) && v.tab === tab) {
        v.inspector.replaceChildren(action(s.t('重新读取', 'Retry loading'), () => openTab(s, v, tab)));
        showError(s, error);
      }
    }
  }

  function appendEvents(s, v, events) {
    const bottom = v.scroll.scrollHeight - v.scroll.scrollTop - v.scroll.clientHeight < 64;
    const items = doc.createDocumentFragment();
    for (const event of events) {
      if (!Number.isSafeInteger(event?.seq) || event.seq <= v.last) continue;
      v.last = event.seq;
      if (event.type !== 'message' || typeof event.text !== 'string') continue;
      const actor = event.actor || {};
      const agent = actor.type === 'bot' || actor.type === 'agent';
      const mine = !agent && actor.id === v.member.id;
      const name = text(actor.displayName, agent ? 'Bot' : s.t('房间成员', 'Member'));
      const row = node('li', '', 'og-room-message');
      row.dataset.mine = String(mine);
      row.dataset.bot = String(agent);
      const avatar = node('span', Array.from(name)[0] || '·', 'og-room-avatar');
      avatar.setAttribute('aria-hidden', 'true');
      const bubble = node('div', '', 'og-room-bubble');
      const suffix = agent ? ' · Bot' : mine ? s.t(' · 你', ' · You') : '';
      const forBot = event.promptFor?.displayName ? ' → ' + event.promptFor.displayName : '';
      bubble.append(node('p', name + suffix + forBot, 'og-room-speaker'),
        node('p', event.text, 'og-room-message-value'));
      row.append(avatar, bubble);
      items.append(row);
    }
    v.log.append(items);
    if (bottom && !v.chat.hidden) v.scroll.scrollTop = v.scroll.scrollHeight;
  }

  async function poll(s, v) {
    if (!live(s, v) || v.polling) return;
    clearTimeout(s.pollTimer);
    if (doc.hidden) return;
    v.polling = true;
    let wait = 2300;
    try {
      const body = { roomId:v.room.id, limit:50, ...(v.cursor ? { cursor:v.cursor } : {}) };
      const result = await call(s, 'events', body);
      if (!live(s, v)) return;
      appendEvents(s, v, result.events);
      v.cursor = result.cursor;
      v.empty.hidden = result.hasMore || v.log.children.length !== 0;
      if (result.hasMore) wait = 100;
      else v.scroll.setAttribute('aria-live', 'polite');
      if (v.disconnected && !s.pending) status(s, '');
      v.disconnected = false;
      if (v.tab === 'game' && !s.pending) {
        const result = await call(s, 'game/view', { roomId:v.room.id });
        if (live(s, v) && v.tab === 'game' && !s.pending &&
            (result.game?.id !== v.game?.id || result.game?.revision !== v.game?.revision)) renderGame(s, v, result.game);
      }
    } catch (error) {
      if (!live(s, v)) return;
      if (error.code === 'room_unavailable' || error.code === 'PLATFORM_SIGN_IN_REQUIRED') {
        s.view = null;
        roomNotice(s, s.t('你已无法访问这个房间。', 'You can no longer access this room.'));
        renderRooms(s);
        showError(s, error);
      } else if (error.code === 'room_invalid_cursor' && v.cursor) {
        v.cursor = undefined;
        v.last = 0;
        v.log.replaceChildren();
        v.scroll.setAttribute('aria-live', 'off');
        wait = 100;
      } else {
        if (!s.pending) status(s, s.t('连接中断，正在重试。', 'Disconnected. Reconnecting…'), true);
        wait = v.disconnected ? 10000 : 4500;
        v.disconnected = true;
      }
    } finally {
      v.polling = false;
      if (live(s, v)) s.pollTimer = setTimeout(() => poll(s, v), wait);
    }
  }

  function heading(s, zh, en) {
    return node('h4', s.t(zh, en));
  }

  function askRevoke(s, label, command, payload, refreshed, trigger) {
    if (s.pending) return;
    s.confirmation.replaceChildren(node('p', label),
      action(s.t('保留', 'Keep'), () => {
        s.confirmation.hidden = true;
        if (trigger.isConnected) trigger.focus({ preventScroll:true });
      }),
      action(s.t('确认撤销', 'Revoke access'), () => perform(s, command, payload, async () => {
        s.confirmation.hidden = true;
        await refreshed();
        status(s, s.t('已撤销。', 'Revoked.'));
        s.notice.focus({ preventScroll:true });
      }), true));
    s.confirmation.hidden = false;
    s.confirmation.querySelector('button').focus();
  }

  async function copyLink(s, link, control) {
    try {
      await navigator.clipboard.writeText(link);
      status(s, s.t('链接已复制。', 'Link copied.'));
    } catch {
      status(s, s.t('请手动复制已选中的链接。', 'Copy the selected link manually.'), true);
      control.focus();
      control.select();
    }
  }

  function drawMembers(s, v) {
    const list = node('ul', '', 'og-room-lines');
    for (const member of v.members || []) {
      const role = member.role === 'owner' ? s.t('房主', 'Owner') : member.role === 'spectator'
        ? s.t('只读观众', 'Spectator') : s.t('来宾', 'Guest');
      const item = node('li');
      item.append(node('p', member.displayName + ' · ' + role));
      if (v.member.permissions.manage && member.id !== v.member.id) {
        const revoke = action(s.t('移除', 'Remove'), () => askRevoke(s,
          s.t('移除后，该来宾无法继续读取或发送消息。', 'This guest will lose access to the room.'),
          'revoke/member', { roomId:v.room.id, memberId:member.id }, async () => {
            Object.assign(v, await call(s, 'details', { roomId:v.room.id }));
            renderInvites(s, v);
          }, revoke));
        item.append(revoke);
      }
      list.append(item);
    }
    return list;
  }

  function renderInvites(s, v) {
    const content = [heading(s, '成员', 'Members'), drawMembers(s, v)];
    if (!v.member.permissions.manage) {
      v.inspector.replaceChildren(...content);
      return;
    }
    const roles = select([['member', s.t('可发言', 'Can participate')], ['spectator', s.t('只读旁听', 'Read-only spectator')]]);
    const hours = select([['1', s.t('1 小时', '1 hour')], ['24', s.t('1 天', '1 day')], ['168', s.t('7 天', '7 days')]]);
    roles.value = v.inviteChoice?.role || 'member';
    hours.value = String(v.inviteChoice?.hours || 24);
    const allow = node('input');
    allow.type = 'checkbox';
    allow.checked = v.inviteChoice?.allowAgent === true;
    const allowField = field(s.t('来宾可以连接自己的 Bot', 'Guest can connect their own Bot'), allow);
    allowField.classList.add('og-room-check');
    allowField.hidden = roles.value === 'spectator';
    roles.addEventListener('change', () => {
      allowField.hidden = roles.value === 'spectator';
      if (allowField.hidden) allow.checked = false;
    });
    const inviteForm = form([field(s.t('来宾权限', 'Guest role'), roles), field(s.t('有效期', 'Valid for'), hours), allowField],
      s.t('生成邀请', 'Create invitation'), () => {
        const choice = { role:roles.value, hours:Number(hours.value), allowAgent:allow.checked };
        perform(s, 'invite', { roomId:v.room.id, ...choice }, async result => {
          v.inviteChoice = choice;
          v.links.unshift({ ...result.invite, link:result.link });
          renderInvites(s, v);
          v.inspector.querySelector('.og-room-copy')?.focus();
          status(s, s.t('邀请已生成。', 'Invitation created.'));
        });
      });
    content.push(heading(s, '邀请来宾', 'Invite a guest'),
      node('p', s.t('持链接的来宾可加入一次。', 'Anyone with the link can use it to join once.'), 'og-room-muted'), inviteForm);
    const invites = new Map((v.invites || []).map(invite => [invite.id, invite]));
    for (const invite of v.links) invites.set(invite.id, { ...invite, ...invites.get(invite.id) });
    for (const invite of [...invites.values()].sort((a,b) => b.createdAt - a.createdAt)) {
      if (invite.expiresAt <= Date.now()) continue;
      const list = node('div', '', 'og-room-invite');
      const expires = new Intl.DateTimeFormat(doc.documentElement.lang, { month:'short', day:'numeric',hour:'numeric',minute:'numeric' });
      const role = invite.role === 'spectator' ? s.t('只读旁听', 'Spectator') : s.t('可发言', 'Participant');
      const details = node('p', role + ' · ' + (invite.used ? s.t('已使用', 'Used') : s.t('有效至 ', 'Expires ') + expires.format(invite.expiresAt)));
      const revoke = action(s.t('撤销', 'Revoke'), () => askRevoke(s,
        s.t('撤销邀请后，新来宾无法用它加入。', 'New guests will be unable to use this invitation.'),
        'revoke/invite', { roomId:v.room.id, inviteId:invite.id }, () => {
          v.links.splice(0, v.links.length, ...v.links.filter(row => row.id !== invite.id));
          v.invites = (v.invites || []).filter(row => row.id !== invite.id);
          renderInvites(s, v);
        }, revoke));
      list.append(details, revoke);
      if (invite.link && !invite.used) {
        const control = node('input');
        control.type = 'text';
        control.readOnly = true;
        control.setAttribute('aria-label', s.t('游客邀请链接', 'Guest invitation link'));
        control.value = invite.link;
        const copy = action(s.t('复制链接', 'Copy link'), () => copyLink(s, invite.link, control), true);
        copy.classList.add('og-room-copy');
        const row = node('div', '', 'og-room-link');
        row.append(control, copy);
        list.append(row);
      }
      content.push(list);
    }
    v.inspector.replaceChildren(...content);
  }

  async function refreshBots(s, v) {
    const [room, local] = await Promise.all([call(s, 'bots/list', { roomId:v.room.id }), call(s, 'localBots')]);
    if (live(s, v) && v.tab === 'bots') renderBots(s, v, room.bindings, local.bots);
  }

  function botSelect(s, bots, name) {
    const choice = select(bots.map(bot => [bot.id, bot.name]), s.t('选择本机 Bot', 'Choose a local Bot'));
    choice.name = name;
    choice.required = true;
    return choice;
  }

  function renderBots(s, v, bindings, bots) {
    const rows = node('ul', '', 'og-room-lines');
    for (const binding of bindings) {
      const line = node('li');
      line.append(node('p', binding.displayName));
      if (v.member.permissions.manage || v.member.id === binding.memberId) {
        const remove = action(s.t('断开', 'Disconnect'), () => askRevoke(s,
          s.t('断开后，这个 Bot 无法继续在房间里发言。', 'This Bot will lose access to the room.'),
          'bots/revoke', { roomId:v.room.id, bindingId:binding.id }, () => refreshBots(s, v), remove));
        line.append(remove);
      }
      rows.append(line);
    }
    const content = [heading(s, '房间里的 Bot', 'Bots in this room'), bindings.length
      ? rows : node('p', s.t('还没有连接 Bot。', 'No Bots are connected.'), 'og-room-muted')];
    if (v.member.permissions.bindAgent) {
      if (bots.length) {
        const choice = botSelect(s, bots, 'local-bot');
        content.push(form([field(s.t('我的 Bot', 'My Bot'), choice)], s.t('连接到房间', 'Connect to room'),
          () => perform(s, 'bots/bind', { roomId:v.room.id, botId:choice.value }, async () => {
            await refreshBots(s, v);
            status(s, s.t('Bot 已连接。', 'Bot connected.'));
          })));
      } else content.push(node('p', s.t('暂无配置好模型的本机 Bot。', 'No local Bots have a model configured.'), 'og-room-muted'));
    }
    if (v.member.permissions.send && bindings.length) {
      const choice = select(bindings.map(binding => [binding.id, binding.displayName]));
      choice.required = true;
      const prompt = node('textarea');
      prompt.required = true;
      prompt.maxLength = 8192;
      prompt.rows = 3;
      content.push(heading(s, '请 Bot 回复', 'Ask a Bot'),
        form([field(s.t('发给', 'To'), choice), field(s.t('问题', 'Prompt'), prompt)], s.t('发送给 Bot', 'Send to Bot'), () => {
          const question = prompt.value.trim();
          if (!question) return;
          if (new TextEncoder().encode(question).length > 8192) {
            status(s, s.t('请缩短问题再发送。', 'Shorten the prompt and try again.'), true);
            return;
          }
          perform(s, 'bots/request', { roomId:v.room.id, bindingId:choice.value, prompt:question }, async () => {
            prompt.value = '';
            status(s, s.t('已交给 Bot。回复会出现在房间消息中。', 'Request sent. The reply will appear in the room.'));
          });
        }));
    }
    v.inspector.replaceChildren(...content);
  }

  async function openPair(s) {
    if (!live(s) || !s.canUse || s.pending) return;
    const sequence = ++s.selection;
    clearTimeout(s.pollTimer);
    s.view = null;
    s.confirmation.hidden = true;
    renderRooms(s);
    roomNotice(s, s.t('正在读取本机 Bot…', 'Loading local Bots…'));
    try {
      const result = await call(s, 'localBots');
      if (!live(s) || sequence !== s.selection) return;
      if (!result.bots.length) {
        roomNotice(s, s.t('暂无配置好模型的本机 Bot。', 'No local Bots have a model configured.'));
        return;
      }
      const link = input('pairing-link', 1200);
      link.autocapitalize = 'off';
      link.spellcheck = false;
      const choice = botSelect(s, result.bots, 'paired-bot');
      s.workspace.replaceChildren(node('h3', s.t('连接 Bot 邀请', 'Connect a Bot invitation'), 'og-room-title'),
        form([field(s.t('Bot 连接链接', 'Bot pairing link'), link),
          field(s.t('我的 Bot', 'My Bot'), choice)], s.t('连接 Bot', 'Connect Bot'), () => {
          const pairingLink = link.value.trim();
          if (!pairingLink) return;
          perform(s, 'bots/redeem', { pairingLink, botId:choice.value }, async () => {
            link.value = '';
            status(s, s.t('Bot 已连接。', 'Bot connected.'));
          });
        }));
      link.focus({ preventScroll:true });
    } catch (error) {
      if (live(s) && sequence === s.selection) showError(s, error);
    }
  }

  function renderGame(s, v, game) {
    v.game = game;
    const roomId = v.room.id;
    const manage = v.member.permissions.manage;
    const play = v.member.permissions.send;
    const content = [heading(s, '斗地主', 'Doudizhu')];
    const command = (kind, body, render = result => renderGame(s, v, result.game)) => perform(s, 'game/' + kind,
      { roomId, ...(game ? { gameId:game.id } : {}), ...body }, async result => {
        if (live(s, v) && v.tab === 'game') await render(result);
      });
    if (!game || game.status === 'finished' || game.status === 'cancelled') {
      if (manage) content.push(action(s.t('新开一局', 'New game'), () => perform(s, 'game/create', { roomId },
        result => renderGame(s, v, result.game)), true));
      if (game?.status === 'finished') {
        const replay = node('ol', '', 'og-room-replay');
        const winners = game.observation?.result?.winnerBotIds || [];
        if (winners.length) content.push(node('p', s.t('获胜：', 'Won: ') +
          winners.map(id => game.seats.find(seat => seat.memberId === id)?.displayName).filter(Boolean).join('、')));
        content.push(action(s.t('查看回放', 'View replay'), async () => {
          try {
            const result = await call(s, 'game/replay', { roomId, gameId:game.id });
            if (live(s, v) && v.tab === 'game' && v.game === game) replay.replaceChildren(...result.events.map(event => {
              const player = game.seats.find(seat => seat.memberId === event.memberId)?.displayName || s.t('玩家', 'Player');
              return node('li', player + ' · ' + (event.controller === 'agent' ? 'AI · ' : '') + event.label);
            }));
          } catch (error) { if (live(s, v)) showError(s, error); }
        }), replay);
      }
      if (!manage && !game) content.push(node('p', s.t('等待房主开启牌桌。', 'Waiting for the owner to start a table.'), 'og-room-muted'));
      v.inspector.replaceChildren(...content);
      return;
    }
    const seats = node('ul', '', 'og-room-lines');
    for (const seat of game.seats) {
      const row = node('li');
      const player = game.observation?.players?.find(item => item.botId === seat.memberId);
      const position = s.t('座位 ', 'Seat ') + String(seat.index + 1);
      const playerLabel = seat.memberId ? [seat.displayName || s.t('已离开', 'Left'),
        seat.controller === 'agent' ? s.t('AI 托管', 'AI controlled') : '',
        Number.isSafeInteger(player?.count) ? player.count + s.t(' 张牌', ' cards') : ''].filter(Boolean).join(' · ') : s.t('空位', 'Empty');
      row.append(node('p', position + ' · ' + playerLabel));
      if (game.status === 'lobby' && play && (!seat.memberId || v.member.id === seat.memberId)) {
        row.append(action(v.member.id === seat.memberId ? s.t('离座', 'Leave seat') : s.t('入座', 'Take seat'),
          () => command('seat', { seatIndex:v.member.id === seat.memberId ? null : seat.index })));
      }
      seats.append(row);
    }
    content.push(seats);
    if (game.status === 'lobby' && manage) {
      const start = action(s.t('开始牌局', 'Start game'), () => command('start', {}), true);
      start.disabled = game.seats.some(seat => !seat.active);
      content.push(start);
    }
    if (game.status === 'active') {
      const whose = game.seats.find(seat => seat.memberId === game.observation?.currentBotId);
      if (whose) content.push(node('p', s.t('当前回合', 'Current turn') + ' · ' + (whose.displayName || s.t('玩家', 'Player'))));
      const mySeat = game.mySeat;
      if (mySeat) {
        const hand = game.observation?.players?.find(player => player.botId === v.member.id)?.hand;
        if (Array.isArray(hand)) content.push(heading(s, '我的牌', 'My hand'), node('p', hand.join(' '), 'og-room-hand'));
        if (mySeat.controller === 'agent' || mySeat.agentAvailable) content.push(action(mySeat.controller === 'agent'
          ? s.t('接回座位', 'Take back control') : s.t('交给我的 AI', 'Use my AI'), () => command('control',
          { expectedEpoch:mySeat.controllerEpoch, mode:mySeat.controller === 'agent' ? 'human' : 'agent' })));
        if (game.actions?.length) {
          const moves = select(game.actions.map(move => [move.id, move.label]), s.t('选择合法动作', 'Choose a legal move'));
          moves.required = true;
          content.push(form([field(s.t('动作', 'Move'), moves)], s.t('确认出牌', 'Make move'), () => command('move',
            { turn:game.observation.turn, controllerEpoch:mySeat.controllerEpoch, actionId:moves.value }, async () => {
              const result = await call(s, 'game/view', { roomId });
              if (live(s, v)) renderGame(s, v, result.game);
            })));
        }
      }
    }
    v.inspector.replaceChildren(...content);
  }

  function open({ bridge = root.grokbot, opener, translate, onOpenAccount } = {}) {
    if (active || typeof bridge?.guestRoom !== 'function') return;
    const t = translate || ((zh, en) => doc.documentElement.lang === 'en' ? en : zh);
    const dialog = node('dialog', '', 'openbot-guest-rooms');
    dialog.id = 'openbot-guest-rooms';
    const title = node('h2', t('协作房间', 'Collaboration rooms'));
    title.id = 'openbot-guest-rooms-title';
    dialog.setAttribute('aria-labelledby', title.id);
    const header = node('header', '', 'og-room-head');
    const close = action(t('关闭', 'Close'), () => { if (!s.pending) dialog.close(); });
    close.autofocus = true;
    header.append(title, close);
    const body = node('div', '', 'og-room-body og-room-body-single');
    const sidebar = node('aside', '', 'og-room-sidebar');
    sidebar.hidden = true;
    const workspace = node('section', '', 'og-room-workspace');
    body.append(sidebar, workspace);
    const notice = node('p', '', 'og-room-notice');
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-atomic', 'true');
    notice.tabIndex = -1;
    const confirmation = node('div', '', 'og-room-confirm');
    confirmation.hidden = true;
    dialog.append(header, body, confirmation, notice);
    const s = active = { bridge, opener, t, onOpenAccount, dialog, body, sidebar, workspace, notice,
      confirmation, rooms:[], attempts:new Map(), links:new Map(), selection:0 };
    buildSidebar(s);
    renderRooms(s);
    const reloadAccount = () => { if (live(s)) reload(s); };
    const visibility = () => { if (s.view) poll(s, s.view); };
    doc.addEventListener('openbot:platform-account-closed', reloadAccount);
    doc.addEventListener('visibilitychange', visibility);
    dialog.addEventListener('cancel', event => {
      if (s.pending) event.preventDefault();
      else if (!confirmation.hidden) {
        event.preventDefault();
        confirmation.querySelector('button')?.click();
      }
    });
    dialog.addEventListener('close', () => {
      clearTimeout(s.pollTimer);
      doc.removeEventListener('openbot:platform-account-closed', reloadAccount);
      doc.removeEventListener('visibilitychange', visibility);
      active = undefined;
      dialog.remove();
      restoreFocus(s);
    }, { once:true });
    doc.body.append(dialog);
    dialog.showModal();
    reload(s);
  }

  root.OpenBotGuestRooms = Object.freeze({ open });
})(window);
