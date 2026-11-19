(function () {
  'use strict';

  function tr(zh, en) {
    return window.OpenBotI18n ? window.OpenBotI18n.t(zh, en) : zh;
  }

  function button(label) {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'btn';
    control.textContent = label;
    return control;
  }

  function showServices(opener) {
    const bridge = window.grokbot;
    const dialog = document.createElement('dialog');
    dialog.className = 'owner-services-dialog';
    const heading = document.createElement('h3');
    heading.id = 'owner-services-title';
    heading.textContent = tr('消息与提醒', 'Messages and reminders');
    dialog.setAttribute('aria-labelledby', heading.id);

    const note = document.createElement('p');
    note.textContent = tr('收件目标由你配置；每次发送仍需确认。默认不发送任何消息。', 'You configure recipients. Each send still requires confirmation. No messages are sent by default.');
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    const list = document.createElement('div');
    dialog.append(heading, note, list);

    function field(text, type = 'text') {
      const wrap = document.createElement('label');
      wrap.textContent = text;
      const input = document.createElement('input');
      input.type = type;
      input.className = 't';
      wrap.append(input);
      dialog.append(wrap);
      return input;
    }

    const id = field(tr('收件目标标识', 'Recipient ID'));
    const url = field(tr('收件地址（HTTPS 或本机地址）', 'Recipient URL (HTTPS or local)'), 'url');
    const save = button(tr('保存收件目标', 'Save recipient'));
    dialog.append(save);

    const reminder = field(tr('提醒内容', 'Reminder'));
    reminder.maxLength = 1000;
    const due = field(tr('提醒时间', 'Reminder time'), 'datetime-local');
    const add = button(tr('添加提醒', 'Add reminder'));
    const reload = button(tr('重新读取', 'Reload'));
    reload.hidden = true;
    const close = button(tr('关闭', 'Close'));
    dialog.append(add, status, reload, close);
    document.body.append(dialog);

    let current = null;
    let busy = false;
    let writing = false;
    const unavailable = tr('暂时无法读取或更新消息与提醒，请重试。', 'Messages and reminders are temporarily unavailable. Try again.');

    async function action(name, input) {
      const result = await bridge.ownerServicesAction({ action: name, input });
      if (!result?.ok) throw new Error(result?.code);
      return result;
    }

    function updateControls() {
      save.disabled = add.disabled = busy || !current;
      reload.disabled = busy;
      close.disabled = writing;
      list.querySelectorAll('button').forEach(control => { control.disabled = busy || !current; });
    }

    function addRow(text, label, work, success) {
      const line = document.createElement('p');
      line.textContent = text;
      if (work) {
        const control = button(label);
        control.onclick = () => perform(work, control, success);
        line.append(control);
      }
      list.append(line);
    }

    async function readState() {
      try {
        current = await action('state');
      } catch (error) {
        current = null;
        reload.hidden = false;
        throw error;
      }
      reload.hidden = true;
      list.replaceChildren();
      for (const recipient of current.recipients) {
        addRow(recipient.id + ' · ' + recipient.url, tr('移除', 'Remove'),
          () => action('configure', { recipients: current.recipients.filter(item => item.id !== recipient.id) }),
          tr('收件目标已移除。', 'Recipient removed.'));
      }
      for (const grant of current.grants.filter(item => item.enabled)) {
        addRow(grant.botId + ' → ' + grant.recipientId, tr('撤权', 'Revoke'),
          () => action('revoke', { grantId: grant.id, expectedRevision: grant.revision }),
          tr('发送权限已撤销。', 'Send permission revoked.'));
      }
      for (const policy of current.policies.filter(item => item.revokedAt == null)) {
        addRow((policy.sourcePayload?.message || '') + ' · ' + new Date(policy.notBefore).toLocaleString(),
          tr('取消提醒', 'Cancel reminder'), () => action('revokeReminder', { id: policy.id }),
          tr('提醒已取消。', 'Reminder canceled.'));
      }
      for (const item of current.inbox) addRow((item.message || '') + ' · ' + item.state);
    }

    async function perform(work, trigger, receipt = '') {
      if (busy || (receipt && !current)) return;
      const restoreFocus = trigger && trigger === document.activeElement;
      const rowIndex = Array.from(list.querySelectorAll('button')).indexOf(trigger);
      busy = true;
      writing = Boolean(receipt);
      updateControls();
      status.textContent = writing ? tr('正在处理…', 'Working…') : tr('正在读取…', 'Loading…');
      let accepted = false;
      try {
        await work();
        accepted = writing;
        if (accepted) await readState();
        status.textContent = receipt;
      } catch (error) {
        status.textContent = accepted ? receipt + ' ' + tr('列表暂未更新，可以重新读取。', 'The list did not refresh. Reload it to see the change.')
          : error?.validationMessage || unavailable;
      } finally {
        busy = writing = false;
        updateControls();
        if (restoreFocus && dialog.open && (document.activeElement === document.body || document.activeElement === dialog)) {
          const controls = list.querySelectorAll('button:not(:disabled)');
          const next = trigger.isConnected && !trigger.hidden && !trigger.disabled ? trigger
            : !reload.hidden ? reload : controls[Math.min(rowIndex, controls.length - 1)] || id;
          next.focus();
        }
      }
    }

    function validationMessage(message) {
      return Object.assign(new Error(), { validationMessage: message });
    }

    save.onclick = () => perform(async () => {
      const rawId = id.value;
      const rawUrl = url.value;
      const recipientId = rawId.trim();
      if (!recipientId || !rawUrl.trim() || !url.checkValidity()) {
        throw validationMessage(tr('请输入收件目标标识和有效的地址。', 'Enter a recipient ID and a valid URL.'));
      }
      await action('configure', {
        recipients: [...current.recipients.filter(item => item.id !== recipientId), { id: recipientId, url: rawUrl.trim() }]
      });
      if (id.value === rawId && url.value === rawUrl) id.value = url.value = '';
    }, save, tr('收件目标已保存。', 'Recipient saved.'));

    add.onclick = () => perform(async () => {
      const text = reminder.value;
      const at = new Date(due.value).getTime();
      if (!text.trim() || !Number.isFinite(at) || at <= Date.now()) {
        throw validationMessage(tr('请填写提醒内容和将来的时间。', 'Enter a reminder and a future time.'));
      }
      const operationId = 'reminder_' + crypto.randomUUID();
      await action('reminder', {
        operationId, sourceId: operationId, occurrenceId: operationId, category: 'reminder',
        message: text.trim(), dueAt: at, expiresAt: at + 86400000, quietHours: null, allowUrgent: false
      });
      if (reminder.value === text) reminder.value = '';
    }, add, tr('提醒已添加。', 'Reminder added.'));

    reload.onclick = () => perform(readState, reload);
    close.onclick = () => dialog.close();
    dialog.addEventListener('cancel', event => { if (writing) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      dialog.remove();
      opener.focus();
    });
    updateControls();
    dialog.showModal();
    perform(readState);
  }

  function mount() {
    const panel = document.getElementById('set-panel-data');
    if (!panel || document.getElementById('owner-services-open')) return;
    const row = document.createElement('div');
    row.className = 'setting-row';
    const label = document.createElement('span');
    label.className = 'setting-label';
    label.textContent = tr('消息与提醒', 'Messages and reminders');
    const open = button(tr('管理', 'Manage'));
    open.id = 'owner-services-open';
    open.onclick = () => showServices(open);
    row.append(label, open);
    panel.append(row);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
