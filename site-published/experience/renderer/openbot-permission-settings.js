/* Desktop permission preferences. Read projections are authoritative and can
 * also arrive from a different window while the settings dialog is open. */
(function (root) {
  'use strict';

  function mount({ bridge, tr, activeBot, isPlanBot, isCodexBot, canUseCodexBackup, applyRemoteState, onPolicy }) {
    const el = id => document.getElementById(id);
    const section = el('set-bot-permission-section');
    const choices = [...section.querySelectorAll('input[name="set-default-bot-permission"]')];
    const autoTools = el('set-perm-auto-tools');
    const apply = el('set-perm-apply-all');
    const confirm = el('set-perm-confirm');
    const cancel = el('set-perm-cancel');
    const status = el('set-perm-status');
    const overrides = el('set-perm-overrides');
    const retry = el('set-perm-retry');
    const relay = el('set-auto-relay-switch');
    const relayStatus = el('set-auto-relay-status');
    const hasPolicy = typeof bridge?.botPermissionPolicyAction === 'function';
    let current = null;
    let writing = false;
    let readVersion = 0;
    let relayPendingFor = null;

    function announce(text = '', error = false) {
      status.textContent = text;
      status.classList.toggle('error', error);
    }
    function dismiss(focus) {
      if (confirm.hidden) return;
      confirm.hidden = true;
      apply.hidden = false;
      apply.setAttribute('aria-expanded', 'false');
      overrides.hidden = false;
      if (focus) apply.focus({ preventScroll: true });
    }
    function draw() {
      const disabled = !current || writing;
      choices.forEach(radio => {
        radio.disabled = disabled;
        radio.checked = current?.defaultMode === radio.value;
      });
      autoTools.checked = Boolean(current?.autoEnableTools);
      autoTools.disabled = disabled;
      apply.disabled = disabled;
      const count = Number(current?.overriddenCount) || 0;
      overrides.textContent = count > 0
        ? tr(count + ' 个 Bot 使用独立权限', count + (count === 1 ? ' Bot has its own permissions' : ' Bots have their own permissions'))
        : '';
    }
    function accept(snapshot) {
      if (!snapshot || snapshot.ok === false || !choices.some(radio => radio.value === snapshot.defaultMode)) return false;
      readVersion++;
      dismiss(confirm.contains(document.activeElement));
      current = snapshot;
      retry.hidden = true;
      announce();
      draw();
      onPolicy(snapshot);
      return true;
    }
    async function read() {
      if (writing) return;
      dismiss(false);
      current = null;
      draw();
      retry.hidden = true;
      if (!hasPolicy) {
        announce(tr('请在 Bot Studio 桌面版调整权限。', 'Manage permissions in Bot Studio for desktop.'));
        return;
      }
      const id = ++readVersion;
      announce(tr('正在读取权限…', 'Loading permissions…'));
      try {
        const result = await bridge.botPermissionPolicyAction({ action: 'get' });
        if (id !== readVersion || accept(result)) return;
      } catch (_) {
        if (id !== readVersion) return;
      }
      announce(tr('未能读取默认权限，请重试。', 'Couldn’t load default permissions. Try again.'), true);
      retry.hidden = false;
    }
    async function write(request, control) {
      if (!current || writing) return;
      readVersion++;
      const focused = document.activeElement === control || confirm.contains(document.activeElement);
      dismiss(false);
      writing = true;
      [apply,autoTools,...choices].forEach(item => { item.disabled = true; });
      announce(tr('正在保存…','Saving…'));
      try {
        const result = await bridge.botPermissionPolicyAction(request);
        if (!result?.ok || !accept(result)) throw new Error('PERMISSIONS_NOT_SAVED');
        if (request.action === 'apply-to-all') {
          const n = Number(result.appliedBotsCount);
          announce(Number.isSafeInteger(n)
            ? tr('已应用到 ' + n + ' 个 Bot。', 'Applied to ' + n + (n === 1 ? ' Bot.' : ' Bots.'))
            : tr('已应用到所有 Bot。', 'Applied to all Bots.'));
        }
      } catch (_) {
        announce(tr('未能确认保存结果，请重新读取权限后再试。', 'Couldn’t confirm the change. Reload permissions and try again.'), true);
        retry.hidden = false;
      } finally {
        writing = false;
        draw();
        if (focused && document.activeElement === document.body && control.getClientRects().length) {
          control.focus({ preventScroll: true });
        }
      }
    }

    choices.forEach(radio => radio.addEventListener('change', () => {
      if (!radio.checked) return;
      write({ action: 'set-default', mode: radio.value, autoEnableTools: radio.value !== 'ask' }, radio);
    }));
    autoTools.addEventListener('change', () => {
      if (current) write({ action: 'set-default', mode: current.defaultMode, autoEnableTools: autoTools.checked }, autoTools);
    });
    retry.addEventListener('click', async () => {
      await read();
      if (document.activeElement === document.body) (current ? choices.find(item => item.checked) : retry)?.focus();
    });
    apply.addEventListener('click', () => {
      if (!current || writing) return;
      const title = el('set-perm-title-' + current.defaultMode).firstElementChild.textContent;
      const n = Number(current.overriddenCount) || 0;
      el('set-perm-confirm-copy').textContent = tr(
        '所有 Bot 将使用「' + title + '」。' + (n ? '将覆盖 ' + n + ' 个 Bot 的独立设置。' : '') +
          (current.autoEnableTools ? '同时为支持的本机 Bot 开启工具。' : '已开启的工具保持不变。'),
        'Apply “' + title + '” to all Bots? ' + (n ? 'This replaces ' + n + (n === 1 ? ' override. ' : ' overrides. ') : '') +
          (current.autoEnableTools ? 'Tools will be enabled for eligible local Bots.' : 'Tools already enabled will stay on.')
      );
      announce();
      apply.hidden = true;
      apply.setAttribute('aria-expanded', 'true');
      overrides.hidden = true;
      confirm.hidden = false;
      cancel.focus();
    });
    cancel.addEventListener('click', () => dismiss(true));
    confirm.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    });
    el('set-perm-confirm-apply').addEventListener('click', () => {
      if (confirm.hidden || !current) return;
      write({ action: 'apply-to-all', mode: current.defaultMode, enableTools: Boolean(current.autoEnableTools) }, apply);
    });
    document.addEventListener('openbot:settings-section-change', event => {
      if (event.detail?.section !== 'general' || event.detail?.searching) dismiss(false);
    });
    if (hasPolicy && typeof bridge.onBotPermissionPolicyChanged === 'function') {
      bridge.onBotPermissionPolicyChanged(accept);
    }

    function syncRelay() {
      const bot = activeBot();
      const bound = !!bot && isPlanBot(bot);
      const codex = !bound && !!bot && isCodexBot(bot);
      const backup = codex && bridge?.isDesktop === true && canUseCodexBackup(bot);
      const supported = !!bot && typeof bridge?.smartRouteAction === 'function' && !bound && (!codex || backup);
      const row = el('set-auto-relay-row');
      const title = el('set-auto-relay-label');
      row.classList.toggle('is-route-bound', bound || codex);
      row.hidden = !supported && !bound && !codex;
      title.textContent = backup
        ? tr('允许使用 Codex 备用账号', 'Allow a Codex backup account')
        : codex ? tr('仅使用当前 Codex 账号', 'Current Codex account only')
        : tr('无法回复时自动切换通道', 'Switch channels if this Bot can’t reply');
      const target = el('set-auto-relay-target');
      const label = bot && root.OpenBotAgentBrand?.createBotAgentIdentity?.(root.document, {bot});
      if (target) target.replaceChildren(label || bot?.name || '');
      relay.disabled = !supported || bot.id === relayPendingFor;
      relay.checked = supported && bot.routingPolicy?.fallbackEnabled !== false;
      el('set-auto-relay-note').textContent = bound
        ? tr('此 Bot 已绑定 ChatGPT 订阅，不会自动切换到其他通道。', 'This Bot uses a ChatGPT plan and won’t switch channels automatically.')
        : backup
          ? (relay.checked
            ? tr('在聊天「路由」中单独授权备用账号。关闭会撤销授权。', 'Authorize a backup in chat under Routing. Turning this off revokes it.')
            : tr('开启后，仍需在聊天「路由」中选择并授权备用账号。', 'Turn this on, then choose and authorize a backup under Routing in chat.'))
          : codex
          ? tr('登录失效时会提示重新登录，消息不会转给其他服务。', 'If signed out, you’ll be asked to sign in. Messages stay with Codex.')
          : tr('首选通道不可用时，允许通过其他可用通道继续回复。', 'Allow another available channel to reply if the preferred one is unavailable.');
    }
    relay.addEventListener('change', async () => {
      const bot = activeBot();
      if (!bot || isPlanBot(bot) || relay.disabled ||
          (isCodexBot(bot) && (bridge?.isDesktop !== true || !canUseCodexBackup(bot)))) return syncRelay();
      relayPendingFor = bot.id;
      relay.disabled = true;
      relayStatus.textContent = '';
      try {
        // Only toggle eligibility. The host drops any prior grant on disable.
        // Enabling alone must never choose a new account or provider.
        const result = await bridge.smartRouteAction({ action: 'set-policy', botId: bot.id, fallbackEnabled: relay.checked });
        if (!result?.ok || !result.state || (result.botId && result.botId !== bot.id)) throw new Error('ROUTE_NOT_SAVED');
        applyRemoteState(result.state);
      } catch (_) {
        if (activeBot()?.id === bot.id) relayStatus.textContent = tr('未能保存切换设置，请重试。', 'Couldn’t save channel switching. Try again.');
      } finally {
        relayPendingFor = null;
        syncRelay();
      }
    });
    return { read, syncRelay, open() { relayStatus.textContent = ''; syncRelay(); return read(); } };
  }
  root.OpenBotPermissionSettings = { mount };
})(window);
