/* Independent account management panel; no Codex Home or provider secrets. */
(function (root) {
  'use strict';
  const doc = root.document;
  function mount(host, { invoke, translate, showRefresh = true, onUseAccount, onLoginReady, linkedBots, onOpenBot, onRendered, supported = true, isVisible = () => true } = {}) {
    if (!host || typeof invoke !== 'function') throw new Error('An owner account bridge is required');
    const t = (zh, en) => typeof translate === 'function' ? translate(zh, en) : zh;
    const make = (tag, cls, value) => {
      const element = doc.createElement(tag);
      if (cls) element.className = cls;
      if (value !== undefined) element.textContent = value;
      return element;
    };
    const idPattern = /^[a-f0-9]{12}$/;
    let snapshot = null, pending = false, disposed = false, confirmation = null, blocked = false, focusAfter = null;
    let hasAccountSnapshot = false, revealNoticeId = null;
    let reading = false, readQueued = false, revision = 0, loginTimer = null;
    const inBrowser = () => ['awaiting-browser', 'finishing'].includes(snapshot?.login?.status);
    const readyForUse = account => account.status === 'connected' && account.requiresSignIn !== true && account.planEnabled === true;
    function scheduleCheck() {
      root.clearTimeout(loginTimer);
      if (!disposed && !blocked && isVisible() && inBrowser()) {
        // Only the read-only projection is retried if a browser event is missed.
        loginTimer = root.setTimeout(() => refresh(true), 1800);
      }
    }
    let notice = '', error = false;
    const section = make('section', 'multi-home-homes');
    const heading = make('h3', 'multi-home-section-title multi-home-plan-section-title');
    heading.id = 'direct-plan-accounts-title';
    if (root.OpenBotAgentBrand && typeof root.OpenBotAgentBrand.createLogo === 'function') {
      const planMark = root.OpenBotAgentBrand.createLogo(doc, 'openai', { className: 'multi-home-plan-heading-mark', size: 20 });
      if (planMark) heading.appendChild(planMark);
    }
    heading.appendChild(doc.createTextNode(t('ChatGPT 订阅账号', 'ChatGPT plan accounts')));
    section.setAttribute('aria-labelledby', heading.id);
    const info = make('p', 'direct-plan-intro', t('用 ChatGPT 订阅与 Bot 对话，无需填写 API Key。', 'Chat with a Bot using your ChatGPT plan. No API key needed.'));
    const toolbar = make('div', 'multi-home-plan-actions');
    const message = make('p', 'multi-home-message');
    message.setAttribute('role', 'status'); message.setAttribute('aria-live', 'polite'); message.setAttribute('aria-atomic', 'true');
    const list = make('ul', 'multi-home-list');
    section.append(heading, info, toolbar, message, list);
    host.replaceChildren(section);
    const safeAccount = a => a && typeof a.id === 'string' && idPattern.test(a.id) && !a.codexHomeId;
    function btn(label, action, click, className = '') {
      const element = make('button', 'btn' + (className ? ' ' + className : ''), label);
      element.type = 'button'; element.dataset.directPlanAction = action; element.disabled = pending;
      element.addEventListener('click', click);
      return element;
    }
    function closeOtherMenus(event) {
      for (const entry of section.querySelectorAll('.direct-plan-more[open]')) {
        if (!event || !entry.contains(event.target)) entry.open = false;
      }
    }
    function accountOptions(key, label, allowExit) {
      const more = make('details', 'direct-plan-more');
      const toggle = make('summary', '', '···');
      toggle.dataset.directPlanAction = 'more-' + key;
      toggle.setAttribute('aria-label', t('管理账号 · ', 'Manage account · ') + label);
      toggle.title = t('管理账号', 'Manage account');
      const options = make('div', 'direct-plan-menu');
      options.append(btn(t('管理用量', 'Manage usage'), 'usage', () => {
        more.open = false; toggle.focus({ preventScroll:true });
        perform('planUsage', {});
      }));
      if (allowExit) options.append(btn(t('退出账号', 'Sign out'), 'exit-' + key, () => {
        confirmation = key; focusAfter = 'cancel-exit-' + key; render();
      }));
      more.append(toggle, options);
      more.addEventListener('keydown', event => {
        if (event.isComposing || event.defaultPrevented) return;
        if (event.key === 'Escape' && more.open) {
          event.preventDefault(); event.stopPropagation();
          more.open = false; toggle.focus({preventScroll:true});
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault(); event.stopPropagation();
          more.open = true;
          const buttons = [...options.querySelectorAll('button:not([disabled])')];
          const index = buttons.indexOf(doc.activeElement);
          const step = event.key === 'ArrowDown' ? 1 : -1;
          const next = index < 0 ? (step > 0 ? 0 : buttons.length - 1) : (index + step + buttons.length) % buttons.length;
          buttons[next]?.focus({preventScroll:true});
        }
      });
      return more;
    }
    doc.addEventListener('pointerdown', closeOtherMenus, true);
    doc.addEventListener('focusin', closeOtherMenus, true);
    function focusKey() {
      const active = doc.activeElement;
      return section.contains(active) ? active.dataset.directPlanAction : null;
    }
    function render() {
      if (disposed) return;
      const focus = focusKey();
      const available = !blocked && snapshot?.available === true && snapshot.ok !== false;
      const loginPending = inBrowser();
      const rows = Array.isArray(snapshot?.accounts) ? [...new Map(snapshot.accounts.filter(safeAccount).map(a => [a.id, a])).values()] : [];
      toolbar.replaceChildren();
      if (supported && (showRefresh || blocked || snapshot && !available)) toolbar.append(btn(t('刷新状态', 'Refresh status'), 'refresh', () => refresh()));
      if (available && !loginPending) {
        const addAccount = rows.length > 0;
        toolbar.append(btn(addAccount ? t('添加账号', 'Add account') : t('登录 ChatGPT', 'Continue with ChatGPT'), 'sign-in',
          () => perform('directPlanSignIn', {}), addAccount ? '' : 'primary'));
      }
      if (available && loginPending) toolbar.append(btn(t('取消登录', 'Cancel sign-in'), 'cancel', () => perform('directPlanCancelSignIn', {})));
      info.hidden = !!rows.length || !available || loginPending;
      let outcome = '';
      if (!supported) outcome = t('请在 Bot Studio 桌面版登录和管理订阅。', 'Sign in and manage your plan in Bot Studio for desktop.');
      else if (!snapshot) outcome = t('正在读取账号…', 'Checking accounts…');
      else if (!available) outcome = t('暂时无法读取订阅账号，请检查系统钥匙串后刷新。', 'Cannot read plan accounts. Check your system keychain and refresh.');
      else if (loginPending) outcome = snapshot.login.status === 'finishing'
        ? t('正在确认登录…', 'Completing sign-in…')
        : t('请在浏览器中完成授权。完成后会自动返回 Bot Studio。', 'Complete sign-in in your browser. Bot Studio will return automatically.');
      else if (snapshot.login?.status === 'failed') {
        if (snapshot.login.error === 'CHATGPT_LOGIN_TIMEOUT') outcome = t('登录已超时，请重新登录。', 'Sign-in expired. Sign in again.');
        else if (snapshot.login.error === 'CHATGPT_ACCOUNT_MISMATCH') outcome = t('登录的账号与原账号不同。请使用原账号，或选择添加账号。', 'Sign in with the original account, or add a different one.');
        else outcome = t('未能完成登录。请检查网络后重新登录。', 'Sign-in failed. Check your connection and try again.');
      } else if (snapshot.login?.status === 'canceled') outcome = t('已取消本次登录。', 'Sign-in canceled.');
      message.dataset.state = error || snapshot?.login?.status === 'failed' || snapshot && !available ? 'error' : pending || loginPending ? 'pending' : 'idle';
      message.textContent = notice || outcome;
      list.replaceChildren();
      list.hidden = !rows.length;
      for (const account of rows) {
        const key = account.id;
        const item = make('li', 'multi-home-plan-auth');
        const name = make('h4', '', String(account.label || account.email || t('ChatGPT 账号', 'ChatGPT account')).slice(0, 160));
        const ready = readyForUse(account);
        const status = ready ? account.welcomeSeen === true ? t('已授权 · 可选择模型', 'Authorized · choose a model') : t('已授权 · 请确认订阅说明', 'Authorized · acknowledge plan notice')
          : account.status === 'connected' && account.planEnabled !== true ? t('尚未允许订阅使用', 'Plan access not allowed')
            : account.status === 'signing-out' ? t('正在退出', 'Signing out') : t('需要重新登录', 'Sign-in required');
        const statusNode = make('p', 'multi-home-plan-account', status);
        statusNode.dataset.state = ready ? account.welcomeSeen === true ? 'ready' : 'notice' : account.status === 'signing-out' ? 'pending' : 'idle';
        statusNode.setAttribute('role', 'status');
        statusNode.setAttribute('aria-live', 'polite');
        item.dataset.accountId = key;
        item.append(name, statusNode);
        if (ready && account.welcomeSeen !== true) {
          const welcome = make('div', 'multi-home-plan-welcome');
          welcome.dataset.planNoticeFor = key;
          welcome.setAttribute('role', 'group');
          const noticeTitle = make('strong', 'multi-home-plan-notice-title', t('订阅使用说明', 'Plan usage notice'));
          noticeTitle.id = 'direct-plan-notice-title-' + key;
          const noticeText = make('p', 'multi-home-plan-notice-copy', t('关联 Bot 发起推理时会消耗此账号的套餐额度或 credits。账号已授权不代表订阅用量当前可用。', 'Linked Bots consume this account’s plan allowance or credits when they run. Authorization alone does not guarantee plan usage is currently available.'));
          noticeText.id = 'direct-plan-notice-copy-' + key;
          welcome.setAttribute('aria-labelledby', noticeTitle.id);
          welcome.append(noticeTitle, noticeText);
          const actions = make('div', 'multi-home-plan-actions');
          if (available && !loginPending) {
            const acknowledge = btn(t('知道了', 'Got it'), 'ack-' + key, () => perform('directPlanAcknowledge', { accountId: key }), 'primary multi-home-plan-ack');
            acknowledge.setAttribute('aria-describedby', noticeText.id);
            actions.append(acknowledge);
          }
          welcome.append(actions); item.append(welcome);
        }
        if (account.remoteRevocationConfirmed === false) item.append(make('p', 'multi-home-plan-revocation', t('远端撤销尚未确认，请到 ChatGPT 用量设置核对。', 'Remote revocation is unconfirmed. Check ChatGPT usage settings.')));
        if (available && !loginPending) {
          const actions = make('div', 'multi-home-plan-actions');
          if (ready && account.welcomeSeen === true && account.providerId === 'chatgpt-plan_' + key &&
              typeof onUseAccount === 'function' && confirmation !== key) {
            const bots = typeof linkedBots === 'function' && typeof onOpenBot === 'function' ? linkedBots(account.providerId) : [];
            for (const bot of bots) {
              const open = btn('', 'open-' + key + '-' + bot.id, () => onOpenBot(account.providerId, bot.id), 'direct-plan-open');
              const identity = root.OpenBotAgentBrand?.createBotAgentIdentity?.(doc, { bot });
              const label = String(bot.name || 'Bot');
              if (identity) open.appendChild(identity);
              else open.textContent = label;
              if (bot.model) open.appendChild(make('span', 'direct-plan-linked-model', bot.model));
              open.setAttribute('aria-label', t('打开对话 · ', 'Open chat · ') + label + (bot.model ? ' · ' + bot.model : ''));
              actions.appendChild(open);
            }
            actions.append(btn(bots.length ? t('新建 Bot', 'New Bot') : t('选择模型并新建 Bot', 'Choose model and create Bot'), 'use-' + key,
              () => onUseAccount(account.providerId), bots.length ? 'direct-plan-use' : 'primary direct-plan-use'));
          }
          if (!ready && account.status !== 'signing-out') {
            const consent = account.status === 'connected' && account.planEnabled !== true;
            actions.append(btn(consent ? t('允许使用订阅', 'Allow plan use') : t('重新登录', 'Sign in again'), 'reconnect-' + key,
              () => perform('directPlanSignIn', { accountId: key, ...(consent ? { consent: true } : {}) })));
          }
          if (!['signed-out', 'signing-out'].includes(account.status)) {
            if (confirmation === key) {
              const confirm = make('div', 'multi-home-plan-signout-confirm'); confirm.setAttribute('role', 'group');
              confirm.setAttribute('aria-label', t('确认退出账号', 'Confirm sign-out'));
              confirm.append(make('p', '', t('退出会停止关联的订阅请求，并尝试撤销授权。已发生的外部操作不能保证撤回。', 'Signing out stops linked subscription requests and attempts revocation. Effects already performed may not be reversible.')));
              const controls = make('div', 'multi-home-plan-actions');
              controls.append(btn(t('取消', 'Cancel'), 'cancel-exit-' + key, () => { confirmation = null; focusAfter = 'more-' + key; render(); }),
                btn(t('确认退出', 'Confirm sign-out'), 'confirm-exit-' + key, () => { confirmation = null; perform('directPlanSignOut', { accountId: key }); }, 'danger'));
              confirm.append(controls); item.append(confirm);
            }
          }
          if (confirmation !== key) actions.append(accountOptions(key, name.textContent,
            !['signed-out', 'signing-out'].includes(account.status)));
          // Keep the account menu with its label before full-width notices,
          // including the first-use and pending-revocation states. Keep DOM
          // and keyboard order identical in both settings entry points.
          if (actions.childNodes.length) statusNode.after(actions);
        }
        list.append(item);
      }
      if (typeof onRendered === 'function') onRendered(section);
      if (!pending && isVisible() && (focusAfter || focus)) {
        const controls = [...section.querySelectorAll('button,summary[data-direct-plan-action]')].filter(el => {
          const more = el.closest('.direct-plan-more');
          return !more || more.open || el.tagName === 'SUMMARY';
        });
        const next = controls.find(el => el.dataset.directPlanAction === (focusAfter || focus) && !el.disabled) || controls.find(el => !el.disabled);
        focusAfter = null;
        if (next) next.focus({ preventScroll: true });
      }
      if (!pending && isVisible() && revealNoticeId) {
        const noticeId = revealNoticeId;
        revealNoticeId = null;
        const notice = section.querySelector('[data-plan-notice-for="' + noticeId + '"]');
        const acknowledge = section.querySelector('[data-direct-plan-action="ack-' + noticeId + '"]');
        const reveal = () => {
          if (disposed || !notice || !notice.isConnected || !isVisible()) return;
          const scrollPanel = notice.closest('.settings-panels');
          if (!scrollPanel) return;
          const panelRect = scrollPanel.getBoundingClientRect();
          const noticeRect = notice.getBoundingClientRect();
          const inset = 24;
          if (noticeRect.top < panelRect.top + inset) {
            scrollPanel.scrollTop = Math.max(0, scrollPanel.scrollTop + noticeRect.top - panelRect.top - inset);
          } else if (noticeRect.bottom > panelRect.bottom - inset) {
            scrollPanel.scrollTop += noticeRect.bottom - panelRect.bottom + inset;
          }
          if (acknowledge && !acknowledge.disabled) acknowledge.focus({ preventScroll: true });
        };
        if (typeof root.requestAnimationFrame === 'function') root.requestAnimationFrame(reveal);
        else root.setTimeout(reveal, 0);
      }
    }
    async function perform(action, input) {
      const read = action === 'directPlanAccounts';
      if (!supported || disposed || (blocked && !read)) return false;
      if (pending || (read && reading)) {
        if (read) readQueued = true;
        return false;
      }
      const current = ++revision;
      reading = read;
      pending = !read || !hasAccountSnapshot || blocked;
      // A background status check must not destroy a focused button, steal
      // a click or disable cancellation while the user is in the browser.
      if (pending) {
        focusAfter = focusKey();
        error = false; notice = ''; render();
      }
      let repaint = pending;
      try {
        const result = await invoke({ action, input });
        if (disposed || current !== revision) return false;
        if (result?.ok !== true) throw Object.assign(new Error('owner action failed'), { code: result?.code });
        if (action !== 'planUsage') {
          if (!result.directPlan || !Array.isArray(result.directPlan.accounts)) throw new Error('invalid account projection');
          const previousStates = new Map((snapshot?.accounts || []).filter(safeAccount).map(account => [account.id, readyForUse(account)]));
          const waiting = inBrowser();
          const prior = snapshot;
          repaint ||= JSON.stringify(prior) !== JSON.stringify(result.directPlan);
          const hadSnapshot = hasAccountSnapshot;
          snapshot = result.directPlan;
          hasAccountSnapshot = true;
          const newlyAuthorized = snapshot.accounts.find(account => {
            if (!safeAccount(account) || !readyForUse(account)) return false;
            if (waiting && prior.login.accountId && prior.login.accountId !== account.id) return false;
            if (['failed','canceled'].includes(snapshot.login?.status)) return false;
            return previousStates.get(account.id) !== true || (waiting && prior.login.accountId === account.id);
          });
          if (!inBrowser() && newlyAuthorized && (action === 'directPlanSignIn' || read && hadSnapshot)) {
            if (newlyAuthorized.welcomeSeen !== true) revealNoticeId = newlyAuthorized.id;
            focusAfter = (newlyAuthorized.welcomeSeen ? 'use-' : 'ack-') + newlyAuthorized.id;
            if (typeof onLoginReady === 'function' && (waiting || action === 'directPlanSignIn')) onLoginReady();
          } else if (action === 'directPlanAcknowledge') {
            focusAfter = 'use-' + input.accountId;
          } else if (inBrowser() && action === 'directPlanSignIn') {
            focusAfter = 'cancel';
          }
          if (confirmation && !snapshot.accounts.some(a => safeAccount(a) && a.id === confirmation && a.status === 'connected')) confirmation = null;
        }
        blocked = false;
        return true;
      } catch (reason) {
        if (disposed || current !== revision) return false;
        error = true; blocked = true; confirmation = null; repaint = true;
        if (reason?.code === 'CHATGPT_STORE_UNAVAILABLE') notice = t('无法访问系统钥匙串。请解锁后刷新账号状态。', 'Unlock the system keychain and refresh account status.');
        else if (reason?.code === 'CHATGPT_BROWSER_FAILED') notice = t('浏览器未能打开。请检查默认浏览器并刷新。', 'Check your default browser and refresh.');
        else if (reason?.code === 'CHATGPT_LOGIN_BUSY') notice = t('另一个登录正在进行。请先完成或取消，再刷新。', 'Finish or cancel the other sign-in and refresh.');
        else if (read) notice = t('无法读取账号。请刷新状态后再试。', 'Could not load accounts. Refresh to try again.');
        else notice = t('操作未确认。请刷新账号状态后再试，不会自动重试。', 'The operation is unconfirmed. Refresh account status before trying again. No automatic retry.');
        return false;
      } finally {
        if (!disposed && current === revision) {
          reading = pending = false;
          if (repaint) render();
          const again = readQueued;
          readQueued = false;
          if (again && !blocked && (isVisible() || inBrowser())) void refresh(true);
          else scheduleCheck();
        }
      }
    }
    function refresh(automatic = false) {
      // A completion notification can arrive after Settings is closed. Read
      // once for a login started here. Do not start another hidden poll.
      if (automatic === true && (blocked || (!isVisible() && !inBrowser()))) return Promise.resolve(false);
      return perform('directPlanAccounts', {});
    }
    render();
    return { refresh, pause() { root.clearTimeout(loginTimer); closeOtherMenus(); }, redraw: render, dispose() {
      disposed = true; root.clearTimeout(loginTimer);
      doc.removeEventListener('pointerdown', closeOtherMenus, true);
      doc.removeEventListener('focusin', closeOtherMenus, true);
      host.replaceChildren();
    } };
  }
  // A source picker within the existing Bot creation form. Harness and model
  // source remain independent; no second creation service or credential form.
  function mountCreation(host, { invoke, translate, onChange = () => {} } = {}) {
    const t = (zh, en) => typeof translate === 'function' ? translate(zh, en) : zh;
    const make = (tag, cls, text) => { const el = doc.createElement(tag); if (cls) el.className = cls; if (text !== undefined) el.textContent = text; return el; };
    const option = (value, label) => { const el = make('option', '', label); el.value = value; return el; };
    const row = make('div', 'cfg-row');
    const label = make('label', 'f', t('模型来源', 'Model source')); label.htmlFor = 'm-plan-source';
    const select = make('select', 't'); select.id = 'm-plan-source';
    const modelRow = make('div', 'cfg-row');
    const modelLabel = make('label', 'f', t('订阅模型', 'Plan model')); modelLabel.htmlFor = 'm-plan-model';
    const model = make('select', 't'); model.id = 'm-plan-model';
    const status = make('p', 'cfg-note'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const refresh = make('button', 'btn', t('刷新账号', 'Refresh accounts')); refresh.type = 'button';
    row.append(label, select, status, refresh); modelRow.append(modelLabel, model); host.replaceChildren(row, modelRow);
    let epoch = null, eligible = false, busy = false, planOnly = false, serial = 0, loading = false, accounts = [], models = [], source = '', message = '';
    function selected() { return { selected: !!source, ready: (!source && !planOnly) || (!loading && accounts.some(a => a.providerId === source) && models.some(m => m.id === model.value)), providerId: source, model: model.value }; }
    function render() {
      host.classList.toggle('hidden', !eligible); host.hidden = !eligible;
      modelRow.classList.toggle('hidden', !source); modelRow.hidden = !source;
      select.disabled = !eligible || busy || loading; refresh.disabled = !eligible || busy || loading;
      model.disabled = !eligible || busy || loading || !models.length;
      status.textContent = message;
    }
    function fillAccounts() {
      select.replaceChildren(...(planOnly ? [] : [option('', t('默认 API 连接', 'Default API connection'))]), ...accounts.map(a => option(a.providerId, 'ChatGPT · ' + String(a.label || t('订阅账号', 'Plan account')).slice(0, 100))));
      if (source && !accounts.some(a => a.providerId === source)) {
        const unavailable = option(source, t('所选订阅账号暂不可用', 'Selected plan account unavailable'));
        unavailable.disabled = true; select.append(unavailable);
      }
      select.value = source;
    }
    function clearModels() { models = []; model.replaceChildren(option('', t('请选择模型', 'Choose a model'))); }
    async function loadAccounts() {
      if (!eligible || busy || loading) return;
      const request = ++serial;
      loading = true; accounts = []; clearModels(); fillAccounts();
      message = t('正在读取已授权账号…', 'Reading authorized accounts…'); render(); onChange();
      try {
        const result = await invoke({ action: 'directPlanAccounts', input: {} });
        if (serial !== request || !eligible) return;
        const projection = result?.directPlan;
        if (result?.ok !== true || projection?.available !== true || projection.ok === false || !Array.isArray(projection.accounts)) throw Error('unavailable');
        accounts = [...new Map(projection.accounts.filter(a => a && typeof a.id === 'string' && /^[a-f0-9]{12}$/.test(a.id) && a.providerId === 'chatgpt-plan_' + a.id && !a.codexHomeId && a.status === 'connected' && a.planEnabled === true && a.requiresSignIn !== true && a.welcomeSeen === true).map(a => [a.id, a])).values()];
        message = source && !accounts.some(a => a.providerId === source)
          ? (planOnly ? t('原账号已不可用。请选择其他账号或返回设置重新登录。', 'The account is unavailable. Choose another or return to Settings to sign in.') : t('原账号已不可用，请明确选择另一个账号或默认 API。', 'The selected account is unavailable. Explicitly choose another account or the default API.'))
          : accounts.length ? '' : t('可在设置的账号页连接 ChatGPT 订阅。', 'Connect a ChatGPT plan in account settings.');
      } catch (_) { if (serial === request) message = planOnly
        ? t('无法读取订阅账号，请刷新或返回设置检查登录。', 'Refresh accounts or return to Settings to check your sign-in.')
        : t('暂时无法读取订阅账号，仍可选择 API。', 'Plan accounts are unavailable. You can still choose an API.'); }
      finally { if (serial === request && eligible) { loading = false; fillAccounts(); render(); onChange(); if (source && accounts.some(a => a.providerId === source)) loadModels(); } }
    }
    async function loadModels() {
      const requested = source, request = ++serial;
      clearModels(); loading = !!requested; message = requested ? t('正在读取此账号的模型…', 'Reading models for this account…') : ''; render(); onChange();
      if (!requested) return;
      try {
        const accountId = accounts.find(a => a.providerId === requested)?.id;
        const result = await invoke({ action: 'directPlanModels', input: { accountId } });
        if (serial !== request || !eligible || source !== requested) return;
        if (result?.ok !== true || result.accountId !== accountId || !Array.isArray(result.models)) throw Error('invalid catalog');
        models = [...new Map(result.models.filter(m => m && typeof m.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(m.id) && !m.id.includes('://') && !['auto','custom'].includes(m.id.toLowerCase())).slice(0, 200).map(m => [m.id, { id: m.id, name: String(m.name || m.id).slice(0, 160) }])).values()];
        model.replaceChildren(option('', t('请选择模型', 'Choose a model')), ...models.map(m => option(m.id, m.name)));
        message = models.length ? t('仅使用所选账号和模型，不自动切换。', 'Use only the selected account and model, without automatic fallback.') : t('该账号没有可选模型。', 'No models are available for this account.');
      } catch (_) { if (serial === request) message = t('无法读取订阅模型。请刷新账号后重新选择。', 'Could not read plan models. Refresh accounts and choose again.'); }
      finally { if (serial === request && eligible) { loading = false; render(); onChange(); } }
    }
    select.addEventListener('change', () => { source = accounts.some(a => a.providerId === select.value) ? select.value : ''; loadModels(); });
    model.addEventListener('change', onChange); refresh.addEventListener('click', loadAccounts);
    function sync(next) {
      const active = next.eligible === true;
      const changed = next.epoch !== epoch || active !== eligible;
      epoch = next.epoch; eligible = active; busy = next.busy === true; planOnly = next.planOnly === true;
      if (changed) {
        serial++; loading = false; accounts = [];
        source = active && typeof next.providerId === 'string' && /^chatgpt-plan_[a-f0-9]{12}$/.test(next.providerId) ? next.providerId : '';
        clearModels(); fillAccounts(); message = '';
      }
      render();
      if (changed && eligible) loadAccounts();
      return selected();
    }
    render();
    return { sync, selected };
  }
  root.OpenBotDirectPlanAccounts = Object.freeze({ mount, mountCreation });
})(globalThis);
