/* Personal sidebar navigation. Only references are persisted; the two services own the records. */
(function (root) {
  'use strict';

  function create(options) {
    const { bridge, tr, personal, openSpace, notify } = options;
    const doc = root.document;
    const list = doc.getElementById('bot-list');
    const createButton = doc.getElementById('btn-sidebar-create');
    const picker = doc.getElementById('sidebar-workspace-picker');
    const select = picker.querySelector('select');
    const submit = picker.querySelector('[type=submit]');
    const pickerStatus = picker.querySelector('[role=status]');
    let rooms = [], spaces = [], roomRequest = 0, spaceRequest = 0;
    let accountKey = null, accountRevision = 0;

    function storedSpaces() {
      if (!accountKey) return [];
      try {
        const saved = JSON.parse(root.localStorage.getItem('openbot.sidebar.workspace-links.v1.' + accountKey));
        return Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : [];
      } catch (_) { return []; }
    }

    function saveSpaces(ids) {
      if (!accountKey || !personal()) return false;
      try {
        root.localStorage.setItem('openbot.sidebar.workspace-links.v1.' + accountKey, JSON.stringify([...new Set(ids)]));
      } catch (_) {
        notify(tr('工作空间快捷方式未保存', 'Could not save workspace shortcuts'));
        return false;
      }
      render();
      return true;
    }

    function label(record, collection) {
      const twins = collection.filter(other => other.id !== record.id && other.name === record.name);
      if (!twins.length) return record.name;
      const suffix = record.id.slice(-6);
      return record.name + ' · ' + (twins.some(other => other.id.endsWith(suffix)) ? record.id : suffix);
    }

    function render() {
      const active = personal();
      for (const item of doc.querySelectorAll('[data-sidebar-personal]')) item.hidden = !active;
      if (!active && picker.open) picker.close();
      const host = doc.getElementById('sidebar-chat-shortcuts');
      if (!host) return;
      const query = doc.getElementById('sidebar-bot-searchbar').hidden ? '' : doc.getElementById('sidebar-bot-search').value.trim().toLocaleLowerCase();
      const fragment = doc.createDocumentFragment();
      function section(records, type, heading, icon) {
        const matches = records.filter(item => !query || label(item, records).toLocaleLowerCase().includes(query));
        if (!matches.length) return;
        const group = doc.createElement('section');
        const title = doc.createElement('h3');
        title.className = 'bot-list-group-heading';
        title.textContent = heading;
        group.append(title);
        for (const item of matches) {
          const row = doc.createElement('div');
          row.className = 'sidebar-chat-row';
          const button = doc.createElement('button');
          button.type = 'button';
          button.className = 'sidebar-chat-link';
          button.dataset.shortcut = type;
          button.dataset.recordId = item.id;
          button.title = heading + ' · ' + label(item, records);
          button.setAttribute('aria-label', button.title);
          button.innerHTML = root.OpenBotIcons.svg(icon, true);
          const caption = doc.createElement('span');
          caption.textContent = label(item, records);
          button.append(caption);
          row.append(button);
          if (type === 'space') {
            const remove = doc.createElement('button');
            remove.type = 'button';
            remove.className = 'sidebar-shortcut-remove';
            remove.dataset.shortcut = 'remove';
            remove.dataset.recordId = item.id;
            remove.setAttribute('aria-label', tr('移除快捷方式', 'Remove shortcut') + ' · ' + label(item, records));
            remove.title = remove.getAttribute('aria-label');
            remove.innerHTML = root.OpenBotIcons.svg('minus', true);
            row.append(remove);
          }
          group.append(row);
        }
        fragment.append(group);
      }
      if (active) {
        section(rooms, 'room', tr('群聊', 'Group chats'), 'chat');
        const links = storedSpaces();
        section(spaces.filter(space => links.includes(space.id)), 'space', tr('工作空间', 'Workspaces'), 'folder');
      }
      // Background refreshes should preserve an existing focused action.
      const focused = host.contains(doc.activeElement) ? doc.activeElement.dataset : null;
      host.replaceChildren(fragment);
      if (focused) {
        const next = [...host.querySelectorAll('button')].find(button =>
          button.dataset.recordId === focused.recordId && button.dataset.shortcut === focused.shortcut);
        (next || createButton).focus({ preventScroll: true });
      }
      const noBots = list.querySelector('p.space-sidebar-empty');
      if (noBots) noBots.hidden = !!(query && host.childElementCount);
    }

    async function refreshRooms() {
      const ticket = ++roomRequest;
      try {
        const result = await bridge.meetingState();
        if (ticket !== roomRequest) return;
        rooms = (Array.isArray(result?.groupChats) ? result.groupChats : [])
          .filter(item => item && typeof item.id === 'string' && item.id && typeof item.title === 'string')
          .map(item => ({ id: item.id, name: item.title }));
      } catch (_) {
        if (ticket !== roomRequest) return;
        rooms = [];
      }
      render();
    }

    function showOptions() {
      if (!picker.open) return;
      const current = select.value;
      const pinned = storedSpaces();
      const available = spaces.filter(space => !pinned.includes(space.id));
      select.replaceChildren(...available.map(space => new Option(label(space, spaces), space.id)));
      if (available.some(space => space.id === current)) select.value = current;
      submit.disabled = select.disabled = !available.length;
      pickerStatus.textContent = available.length ? '' : tr('没有可添加的工作空间', 'No workspaces to add');
    }

    async function refreshSpaces() {
      const ticket = ++spaceRequest;
      try {
        const result = await bridge.orgWorkspaceState();
        if (ticket !== spaceRequest) return false;
        if (!result || result.ok === false || !Array.isArray(result.spaces)) throw new Error();
        spaces = result.spaces.filter(space => space && typeof space.id === 'string' && space.id && typeof space.name === 'string' &&
          !space.archivedAt && !space.archived && space.status !== 'archived' && space.accessible !== false);
        render();
        showOptions();
        return result;
      } catch (_) {
        if (ticket !== spaceRequest) return false;
        spaces = [];
        render();
        showOptions();
        if (picker.open) pickerStatus.textContent = tr('无法读取工作空间', 'Could not load workspaces');
        return false;
      }
    }

    function setAccount(status) {
      let key = null;
      if (status?.connected === false && typeof status.configured === 'boolean') key = 'local';
      if (status?.connected === true && typeof status.account?.id === 'string' && status.account.id) {
        key = 'account.' + status.account.id;
      }
      if (key === accountKey) return;
      accountKey = key;
      spaceRequest++;
      spaces = [];
      if (picker.open) picker.close();
      render();
      if (key && storedSpaces().length) refreshSpaces();
    }

    async function inspectAccount() {
      const revision = ++accountRevision;
      setAccount(null);
      if (typeof bridge.platformAccountAction !== 'function') { setAccount(null); return; }
      try {
        const result = await bridge.platformAccountAction({ action: 'status', input: {} });
        if (revision === accountRevision) setAccount(result?.ok ? result.status || result : null);
      } catch (_) { if (revision === accountRevision) setAccount(null); }
    }

    function openPicker() {
      if (!personal() || picker.open) return;
      if (!accountKey) {
        notify(tr('无法确认工作空间账号，请重试', 'Could not verify the workspace account. Try again.'));
        inspectAccount();
        return;
      }
      select.replaceChildren();
      submit.disabled = select.disabled = true;
      pickerStatus.textContent = tr('正在读取工作空间…', 'Loading workspaces…');
      picker.showModal();
      refreshSpaces();
    }

    list.addEventListener('click', async event => {
      const button = event.target.closest('[data-shortcut]');
      if (!button || !personal()) return;
      const id = button.dataset.recordId;
      if (button.dataset.shortcut === 'room') {
        if (rooms.some(room => room.id === id)) root.OpenBotMeetings.open({ meetingId: id, opener: button });
      } else if (button.dataset.shortcut === 'remove') {
        saveSpaces(storedSpaces().filter(spaceId => spaceId !== id));
      } else if (button.dataset.shortcut === 'space') {
        const account = accountKey;
        const snapshot = await refreshSpaces();
        if (account !== accountKey || !personal() || !storedSpaces().includes(id)) return;
        if (snapshot && spaces.some(item => item.id === id)) openSpace(id, snapshot);
        else notify(tr('无法打开这个工作空间', 'Could not open this workspace'));
      }
    });
    picker.querySelector('form').addEventListener('submit', async event => {
      event.preventDefault();
      const account = accountKey, id = select.value;
      if (!id || !account || !personal()) return;
      submit.disabled = true;
      if (await refreshSpaces() && picker.open && account === accountKey && personal() && spaces.some(space => space.id === id)) {
        if (saveSpaces(storedSpaces().concat(id))) picker.close();
      }
    });
    picker.querySelector('[data-dismiss]').addEventListener('click', () => picker.close());
    picker.addEventListener('close', () => { if (personal()) createButton.focus(); });
    doc.addEventListener('openbot:platform-account-status', event => { accountRevision++; setAccount(event.detail); });
    doc.addEventListener('openbot:platform-account-closed', inspectAccount);
    if (bridge.onMeetingsChanged) bridge.onMeetingsChanged(refreshRooms);
    if (bridge.onOrgWorkspaceChanged) bridge.onOrgWorkspaceChanged(() => { if (accountKey && (picker.open || storedSpaces().length)) refreshSpaces(); });
    refreshRooms();
    inspectAccount();
    return { render, openPicker };
  }

  root.OpenBotSidebarChatShortcuts = { create };
})(window);
