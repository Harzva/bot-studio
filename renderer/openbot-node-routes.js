(function () {
  'use strict';

  function tr(zh, en) {
    return window.OpenBotI18n ? window.OpenBotI18n.t(zh, en) : zh;
  }

  function routeFeedback(code) {
    if (code === 'ROUTE_PRIVATE_FILE' || code === 'ROUTE_INVALID') {
      return tr('无法登记这份节点配置。请核对文件格式和访问权限。', 'Could not enroll this node. Check the file format and permissions.');
    }
    if (code === 'ROUTE_TOKEN_REQUIRED') {
      return tr('请先在云端节点设置中提供访问令牌。', 'Add an access token in the cloud node settings first.');
    }
    return tr('节点操作暂时无法完成，请重试。', 'The node operation could not finish. Try again.');
  }

  function mount() {
    const panel = document.getElementById('set-panel-data');
    if (!panel || document.getElementById('set-prefer-lan')) return;
    const bridge = window.grokbot;
    const row = document.createElement('label');
    row.className = 'setting-row preference-switch';
    row.dataset.setting = '优先使用局域网';
    row.dataset.settingControl = 'set-prefer-lan';

    const copy = document.createElement('span');
    copy.className = 'preference-switch-main';
    const title = document.createElement('span');
    title.id = 'set-prefer-lan-label';
    title.textContent = tr('优先使用局域网', 'Prefer local LAN');
    const note = document.createElement('span');
    note.className = 'preference-switch-note';
    note.textContent = tr('仅影响已登记安全路径的后续新连接；现有连接保持不变。关闭时使用登记顺序。', 'Affects new connections with enrolled secure routes. Existing connections stay unchanged. When off, use enrollment order.');

    const check = document.createElement('input');
    check.id = 'set-prefer-lan';
    check.type = 'checkbox';
    check.setAttribute('role', 'switch');
    check.setAttribute('aria-labelledby', title.id);
    copy.append(title, note);
    row.append(copy, check);

    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.setAttribute('data-setting-feedback', '');
    const enroll = button(tr('登记安全节点连接', 'Enroll secure node connection'));
    const retry = button(tr('重新读取节点', 'Reload nodes'));
    retry.hidden = true;
    const list = document.createElement('div');
    panel.append(row, enroll, retry, status, list);

    let saved = false;
    let busy = false;
    let configurationReady = false;

    function button(label) {
      const element = document.createElement('button');
      element.type = 'button';
      element.className = 'btn';
      element.textContent = label;
      return element;
    }

    async function action(name, nodeId) {
      const result = await bridge.nodeRouteAction({ action: name, nodeId });
      if (!result?.ok) throw Object.assign(new Error(), { code: result?.code });
      return result;
    }

    function setBusy(value) {
      busy = value;
      enroll.disabled = retry.disabled = busy;
      check.disabled = busy || !configurationReady;
      list.querySelectorAll('button').forEach(control => { control.disabled = busy; });
    }

    async function readBindings() {
      let state;
      try {
        state = await action('state');
      } catch (error) {
        retry.hidden = false;
        throw error;
      }
      retry.hidden = true;
      list.replaceChildren();
      for (const binding of state.bindings) {
        const line = document.createElement('p');
        const connection = binding.connected ? tr('已连接', 'Connected') + ' · ' + binding.route : tr('未连接', 'Disconnected');
        line.textContent = binding.nodeConfigId + ' · ' + binding.nodeId + ' · ' + connection;
        const toggle = binding.connected ? 'disconnect' : 'connect';
        const toggleLabel = binding.connected ? tr('断开', 'Disconnect') : tr('连接', 'Connect');
        for (const [name, label] of [[toggle, toggleLabel], ['remove', tr('撤销登记', 'Revoke enrollment')]]) {
          const control = button(label);
          control.dataset.binding = binding.nodeConfigId;
          control.dataset.control = name === 'remove' ? 'remove' : 'connection';
          control.disabled = busy;
          control.onclick = () => perform(async () => {
            await action(name, binding.nodeConfigId);
            await readBindings();
          }, control);
          line.append(control);
        }
        list.append(line);
      }
    }

    async function perform(work, opener) {
      if (busy) return;
      const restoreFocus = opener && opener === document.activeElement;
      setBusy(true);
      status.textContent = tr('正在处理…', 'Working…');
      try {
        await work();
        status.textContent = '';
      } catch (error) {
        status.textContent = error.code === 'OWNER_CANCELED' ? '' : routeFeedback(error.code);
      } finally {
        setBusy(false);
        if (restoreFocus && document.activeElement === document.body) {
          const matching = Array.from(list.querySelectorAll('button')).find(control =>
            control.dataset.binding === opener.dataset.binding && control.dataset.control === opener.dataset.control);
          const next = opener.isConnected && !opener.hidden ? opener : matching || enroll;
          if (next.getClientRects().length) next.focus();
        }
      }
    }

    async function load() {
      try {
        const config = await bridge.getConfig();
        saved = config.preferLan === true;
        check.checked = saved;
        configurationReady = true;
      } catch (error) {
        retry.hidden = false;
        throw error;
      }
      await readBindings();
    }

    check.onchange = () => perform(async () => {
      const value = check.checked;
      try {
        const result = await bridge.setConfig({ preferLan: value });
        if (!result?.ok) throw new Error();
        saved = value;
      } catch (error) {
        check.checked = saved;
        throw error;
      }
    }, check);
    enroll.onclick = () => perform(async () => {
      await action('enrollFile');
      await readBindings();
    }, enroll);
    retry.onclick = () => perform(load, retry);
    perform(load);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
