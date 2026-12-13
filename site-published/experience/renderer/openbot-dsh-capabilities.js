/* The current Bot's DSH bindings and inspected capabilities. */
(function (root) {
  'use strict';

  const views = new WeakMap();
  let nextId = 0;
  const tr = (zh, en) => root.OpenBotI18n ? root.OpenBotI18n.t(zh, en) :
    (document.documentElement.lang.startsWith('en') ? en : zh);
  const array = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === 'string' ? value : '';
  const hash = /^[a-f0-9]{64}$/i;

  function element(tag, className, value) {
    const node = document.createElement(tag);
    node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function button(className, label, handler) {
    const control = element('button', className, label);
    control.type = 'button';
    control.addEventListener('click', handler);
    return control;
  }

  function isCurrent(view) {
    return views.get(view.container) === view && view.container.isConnected;
  }

  function preferenceOf(value) {
    if (typeof value?.autoInstall !== 'boolean' || !Number.isSafeInteger(value.revision) || value.revision < 0) return null;
    return { autoInstall: value.autoInstall, revision: value.revision };
  }

  function stateOf(result, botId) {
    const state = result?.state ?? result;
    if (result?.ok === false || (result?.botId !== undefined && String(result.botId) !== botId) ||
        String(state?.profile ?? '') !== botId || !Array.isArray(state.boundPlugins)) throw new Error('Unexpected DSH state');
    return state;
  }

  function projections(state) {
    const items = [];
    const seen = new Set();
    const pending = state?.pendingActivation;
    for (const entry of array(state?.boundPlugins)) {
      const key = text(entry?.artifactId) || text(entry?.id);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push({ ...entry, key });
    }
    const pendingId = text(pending?.artifactId);
    if (pendingId && !seen.has(pendingId)) {
      const admitted = array(state?.admitted).find(entry => entry?.artifactId === pendingId);
      items.push({ ...admitted, key: pendingId, artifactId: pendingId, version: text(pending.version),
        enabled: false, status: 'pending' });
    }
    return items;
  }

  function verifiedTools(entry) {
    const fingerprint = text(entry.source?.bundleSha256);
    if (!hash.test(fingerprint) || fingerprint !== entry.inspection?.bundleSha256 || !Array.isArray(entry.inspection?.tools)) return null;
    return new Set(entry.inspection.tools.filter(name => typeof name === 'string' && name));
  }

  function bindingLabel(entry, tools) {
    if (entry.status === 'pending' || entry.status === 'admitted') return tr('待启用', 'Pending');
    if (entry.status === 'unavailable' || entry.status === 'disabled' || entry.enabled === false) return tr('不可用', 'Unavailable');
    return entry.enabled === true && tools ? tr('已绑定', 'Bound') : tr('未核验', 'Unverified');
  }

  function keyFocus(node, key) {
    node.dataset.obDshFocus = key;
    return node;
  }

  function appendTools(section, entry, verified) {
    if (!verified) {
      section.append(element('p', 'ob-dsh-cap__meta', tr('尚未核验此版本的工具。', 'Tools for this version have not been verified.')));
      return;
    }
    const capabilities = array(entry.capabilities);
    const shown = new Set();
    for (const capability of capabilities) {
      const names = Array.from(new Set(array(capability?.tools).filter(name => verified.has(name))));
      if (!names.length) continue;
      const allowed = new Set(capability.enabled === true ? array(capability.allowedTools) : []);
      const group = element('div', 'ob-dsh-cap__capability');
      const title = text(capability.title) || text(capability.id);
      if (title) group.append(element('p', 'ob-dsh-cap__capability-title', title));
      const list = element('ul', 'ob-dsh-cap__tools');
      for (const name of names) {
        shown.add(name);
        const tool = element('li', 'ob-dsh-cap__tool');
        tool.append(element('code', 'ob-dsh-cap__tool-name', name));
        if (!allowed.has(name)) tool.append(element('span', 'ob-dsh-cap__meta', tr('未授权', 'Not allowed')));
        list.append(tool);
      }
      group.append(list);
      section.append(group);
    }
    const unassigned = Array.from(verified).filter(name => !shown.has(name));
    if (unassigned.length) {
      const list = element('ul', 'ob-dsh-cap__tools');
      for (const name of unassigned) {
        const tool = element('li', 'ob-dsh-cap__tool');
        tool.append(element('code', 'ob-dsh-cap__tool-name', name), element('span', 'ob-dsh-cap__meta', tr('未授权', 'Not allowed')));
        list.append(tool);
      }
      section.append(list);
    }
    if (!verified.size) section.append(element('p', 'ob-dsh-cap__meta', tr('未发现工具。', 'No tools were found.')));
  }

  function showFeedback(view, value, failed = false) {
    view.feedback.textContent = value;
    view.feedback.classList.toggle('is-error', failed);
  }

  function mutationMessage(error) {
    switch (error?.code) {
      case 'DSH_HUB_BUSY': return tr('请等当前任务结束后再更改。', 'Wait for the current task to finish before making changes.');
      case 'STALE_REVISION': return tr('插件设置已变化，请重试。', 'Plugin settings have changed. Try again.');
      case 'DSH_HUB_APPROVAL_DENIED': return tr('未批准此更改。', 'This change was not approved.');
      default: return tr('未能确认此更改，请重试。', 'Could not confirm the change. Try again.');
    }
  }

  function configureControls(view) {
    const canRead = view.supported && typeof view.bridge?.getDshHubState === 'function';
    view.add.hidden = !view.supported;
    view.add.disabled = !canRead || view.mutating || typeof view.onOpenMarket !== 'function';
    view.add.setAttribute('aria-disabled', String(view.add.disabled || !!view.opening));
    view.settings.hidden = !view.supported;
    view.toggle.disabled = !view.preference || view.loading || view.mutating ||
      typeof view.bridge?.setDshHubAutoInstall !== 'function';
    view.toggle.checked = view.preference?.autoInstall === true;
    view.list.querySelectorAll('[data-ob-dsh-remove]').forEach(control => { control.disabled = view.loading || view.mutating; });
  }

  function pluginRow(view, entry, expanded) {
    const title = text(entry.title) || text(entry.source?.packageName) || entry.key;
    const version = text(entry.version);
    const tools = verifiedTools(entry);
    const row = element('div', 'ob-dsh-cap__plugin');
    row.dataset.obDshPlugin = entry.key;
    const summary = element('div', 'ob-dsh-cap__summary-row');
    const name = element('span', 'ob-dsh-cap__identity');
    const nameLabel = element('span', 'ob-dsh-cap__name', title);
    nameLabel.title = title;
    name.append(nameLabel);
    if (version) name.append(element('span', 'ob-dsh-cap__meta', version));
    const body = element('div', 'ob-dsh-cap__detail');
    body.hidden = !expanded;
    const right = element('span', 'ob-dsh-cap__row-right');
    right.append(element('span', 'ob-dsh-cap__state', bindingLabel(entry, tools)));
    const toggleBtn = keyFocus(button('ob-dsh-cap__action is-primary', expanded ? tr('收起', 'Hide') : tr('查看详情', 'Details'), () => {
      const opening = body.hidden;
      body.hidden = !opening;
      if (opening) view.expandedPlugins.add(entry.key);
      else view.expandedPlugins.delete(entry.key);
      toggleBtn.setAttribute('aria-expanded', String(opening));
      toggleBtn.textContent = opening ? tr('收起', 'Hide') : tr('查看详情', 'Details');
    }), 'plugin:' + entry.key);
    toggleBtn.setAttribute('aria-expanded', String(expanded));
    right.append(toggleBtn);
    summary.append(name, right);
    row.append(summary);

    const source = text(entry.source?.packageName) || text(entry.artifactId);
    if (source) {
      const origin = entry.source?.type === 'git' ? 'Git' : (entry.source?.packageName ? 'npm' : 'dsh.fish');
      const label = tr('来源', 'Source') + ' · ' + origin;
      const line = element('p', 'ob-dsh-cap__source', label + ' ');
      line.append(element('code', 'ob-dsh-cap__tool-name', source + (version ? '@' + version : '')));
      body.append(line);
    }
    if (entry.status === 'pending') {
      body.append(element('p', 'ob-dsh-cap__meta', tr('等待当前工具批次完成。', 'Waiting for the current tool batch to finish.')));
    } else if (entry.enabled === true) {
      body.append(element('p', 'ob-dsh-cap__meta', tr(
        '此 Bot 的配置已绑定该插件，后续任务会尝试装配。',
        'This plugin is bound in this Bot’s settings and will be loaded when available in future tasks.')));
    }
    appendTools(body, entry, tools);
    if (entry.enabled === true && entry.artifactId && typeof view.bridge?.dshHubAction === 'function') {
      const remove = keyFocus(button('ob-dsh-cap__action ob-dsh-cap__remove', tr('解除绑定', 'Unbind'), () => {
        if (!isCurrent(view) || !remove.isConnected || remove.disabled) return;
        void mutate(view, () => view.bridge.dshHubAction({ botId: view.botId, action: 'remove', artifactId: entry.artifactId }),
          result => {
            const receipt = result?.result ?? result;
            if (receipt?.artifactId !== entry.artifactId || receipt?.enabled !== false) throw new Error('Unexpected DSH unbind receipt');
          });
      }), 'remove:' + entry.key);
      remove.dataset.obDshRemove = '';
      body.append(remove);
    }
    row.append(body);
    return row;
  }

  function hostBridge(view, method) {
    if (typeof view.bridge?.[method] === 'function') return view.bridge[method].bind(view.bridge);
    if (typeof root.grokbot?.[method] === 'function') return root.grokbot[method].bind(root.grokbot);
    return null;
  }

  function renderManifestBox(view) {
    if (!view.manifestBox) return;
    view.manifestBox.replaceChildren();
    const manifest = view.manifest;
    if (!manifest) {
      view.manifestBox.hidden = true;
      if (view.statusText) {
        view.statusDot.className = 'ob-dsh-cap__dot is-muted';
        view.statusText.textContent = tr('插件', 'Plugins');
      }
      return;
    }
    view.manifestBox.hidden = false;
    const iso = manifest.executorIsolation || {};
    const engineReady = Boolean(iso.dshPluginFlowAllowed || (iso.executorId === 'dsh' && iso.blockCode === 'DSH_PROFILE_REVISION_MISSING'));
    const statusLabel = engineReady
      ? tr('插件引擎已就绪', 'Plugin engine ready')
      : iso.blockCode === 'DSH_INSTANCE_TEXT_ONLY'
        ? tr('纯文本会话模式', 'Text-only session')
        : tr('当前执行器独立运行', 'Standalone executor');
    if (view.statusText) {
      view.statusDot.className = 'ob-dsh-cap__dot ' + (engineReady ? 'is-ok' : 'is-muted');
      view.statusText.textContent = statusLabel;
    }
    const states = manifest.states || {};
    const metrics = element('div', 'ob-dsh-cap__metrics-4');
    [
      ['installed', tr('已安装', 'Installed')],
      ['bound', tr('已启用', 'Enabled')],
      ['activeInPlan', tr('待命', 'Ready')],
      ['invoked', tr('已调用', 'Used')],
    ].forEach(([key, label]) => {
      const count = array(states[key]).length;
      const cell = element('div', 'ob-dsh-cap__metric-cell');
      cell.dataset.obDshState = key;
      cell.append(
        element('span', 'ob-dsh-cap__metric-num', String(count)),
        element('span', 'ob-dsh-cap__metric-lbl', label),
      );
      metrics.append(cell);
    });
    view.manifestBox.append(metrics);
    const blockedCount = array(states.blocked).length;
    if (blockedCount > 0) {
      const blockedLine = element('p', 'ob-dsh-cap__blocked-note', tr('受限 ' + blockedCount + ' 项', 'Blocked: ' + blockedCount));
      blockedLine.dataset.obDshState = 'blocked';
      view.manifestBox.append(blockedLine);
    }
    if (!iso.dshPluginFlowAllowed && array(states.installed).length) {
      view.manifestBox.append(element('p', 'ob-dsh-cap__meta',
        tr('已保留历史安装记录：', 'Preserved installed plugins: ') + array(states.installed).slice(0, 6).join(', ')));
    }
    if (view.codexBridge?.ok === true) {
      const bridgeTools = array(view.codexBridge.activeBridgeTools);
      const bridgeRow = element('div', 'ob-dsh-cap__prop-row');
      const copy = element('div', 'ob-dsh-cap__prop-copy');
      copy.append(
        element('span', 'ob-dsh-cap__prop-label', tr('Codex×DSH 桥接', 'Codex×DSH Bridge')),
        element('span', 'ob-dsh-cap__meta', bridgeTools.join(', ') || tr('暂无活跃桥接工具', 'No active bridge tools')),
      );
      bridgeRow.append(copy);
      const recipients = array(view.codexBridge.allowedRecipientBotIds);
      const invokeBridgeFn = hostBridge(view, 'codexDshBridgeInvoke');
      if (recipients.length && invokeBridgeFn) {
        const delegateBtn = button('ob-dsh-cap__action is-primary', tr('向 DSH Bot 委派', 'Delegate'), () => {
          if (!isCurrent(view)) return;
          void mutate(
            view,
            () => invokeBridgeFn(view.botId, 'delegate_to_dsh_bot', {
              targetBotId: recipients[0],
              task: 'DSH capability handoff',
              confirmInHost: true,
            }),
            result => {
              const receipt = result?.result;
              if (receipt?.schema !== 'openbot.task-receipt/1' || !receipt?.receiptId) {
                throw new Error('Unexpected delegation receipt');
              }
              view.lastBridgeReceiptId = receipt.receiptId;
            },
          );
        });
        delegateBtn.dataset.obDshDelegate = recipients[0];
        delegateBtn.disabled = view.loading || view.mutating;
        bridgeRow.append(delegateBtn);
      }
      view.manifestBox.append(bridgeRow);
      if (view.lastBridgeReceiptId) {
        view.manifestBox.append(element('p', 'ob-dsh-cap__meta',
          tr('最近委派回执: ', 'Latest delegation receipt: ') + String(view.lastBridgeReceiptId)));
      }
    }
  }

  function renderL2Box(view) {
    if (!view.l2Box) return;
    view.l2Box.replaceChildren();
    const l2SetFn = hostBridge(view, 'deepseekL2ConfigSet');
    const settings = view.l2Settings;
    if (!settings || !l2SetFn) {
      view.l2Box.hidden = true;
      return;
    }
    view.l2Box.hidden = false;
    const status = view.l2Status || {};
    const head = element('div', 'ob-dsh-cap__sec-head');
    head.append(element('span', 'ob-dsh-cap__sec-title', tr('内置工具与自动安装', 'Built-in tools & auto-install')));
    const keyBtn = button('ob-dsh-cap__action is-primary', tr('配置密钥', 'API keys'), () => {
      const settingsBtn = document.getElementById('btn-settings');
      if (settingsBtn) {
        settingsBtn.click();
        document.getElementById('set-tab-model')?.click();
      } else {
        showFeedback(view, status.configured
          ? tr('宿主密钥已就绪，可在「设置 → 模型」管理。', 'Host credential is ready in Settings → Model.')
          : tr('请前往「设置 → 模型」配置 DeepSeek 密钥。', 'Configure DeepSeek credentials in Settings → Model.'));
      }
    });
    head.append(keyBtn);
    view.l2Box.append(head);
    const toggleSpecs = [
      [
        'deepseek_web_search',
        tr('联网搜索', 'Web search'),
        status.configured
          ? tr('DeepSeek L2 · 宿主密钥已就绪', 'DeepSeek L2 · Host credential ready')
          : tr('DeepSeek L2 · 宿主密钥未配置', 'DeepSeek L2 · Host credential not configured'),
      ],
      [
        'deepseek_read_url',
        tr('网页抓取', 'Read URL'),
        tr('DeepSeek L2 · 正文提取', 'DeepSeek L2 · Content extraction'),
      ],
    ];
    toggleSpecs.forEach(([key, label, sub]) => {
      const row = element('label', 'ob-dsh-cap__prop-row ob-dsh-cap__switch-row');
      const copy = element('span', 'ob-dsh-cap__prop-copy');
      const subEl = element('span', 'ob-dsh-cap__meta', sub);
      subEl.dataset.uiDetailNote = 'true';
      copy.append(element('span', 'ob-dsh-cap__prop-label', label), subEl);
      const box = element('input', 'ob-dsh-cap__switch-input');
      box.type = 'checkbox';
      box.setAttribute('role', 'switch');
      box.checked = settings.enabledTools?.[key] === true;
      box.disabled = view.loading || view.mutating;
      box.dataset.obL2Toggle = key;
      box.addEventListener('change', () => {
        if (!isCurrent(view)) return;
        const checked = box.checked;
        void mutate(view, () => l2SetFn(view.botId, { [key]: checked, expectedRevision: settings.revision }), result => {
          if (result?.settings) view.l2Settings = result.settings;
          if (result?.credentialStatus) view.l2Status = result.credentialStatus;
        });
      });
      row.append(copy, box);
      view.l2Box.append(row);
    });
  }

  function renderList(view) {
    const list = view.list;
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.obDshFocus : '';
    const scroll = view.container.scrollTop;
    list.replaceChildren();
    renderManifestBox(view);
    renderL2Box(view);
    if (view.settingsHead) view.settingsHead.hidden = !view.l2Box.hidden;
    if (!view.supported) {
      list.append(element('p', 'ob-dsh-cap__meta', tr('当前 Bot 不支持 DSH 插件。', 'This Bot does not support DSH plugins.')));
    } else if (view.loadFailed) {
      const note = element('p', 'ob-dsh-cap__meta', tr('未能读取此 Bot 的插件。', 'Could not load this Bot’s plugins.'));
      note.setAttribute('role', 'status');
      list.append(note, keyFocus(button('ob-dsh-cap__action is-primary', tr('重试', 'Retry'), () => void load(view)), 'retry'));
    } else if (!view.state) {
      const note = element('p', 'ob-dsh-cap__meta', tr('正在读取插件…', 'Loading plugins…'));
      note.setAttribute('role', 'status');
      list.append(note);
    } else {
      const items = projections(view.state);
      if (items.length) {
        for (const item of items) list.append(pluginRow(view, item, view.expandedPlugins.has(item.key)));
      } else {
        const emptyNote = element('p', 'ob-dsh-cap__meta', tr('当前尚未绑定任何扩展插件，可点击右上角添加。', 'No bound plugins yet. Click + Add plugin above.'));
        emptyNote.dataset.uiDetailNote = 'true';
        list.append(emptyNote);
      }
    }
    configureControls(view);
    if (focused) {
      const target = Array.from(list.querySelectorAll('[data-ob-dsh-focus]'))
        .find(item => item.dataset.obDshFocus === focused && !item.disabled);
      (target || view.add).focus({ preventScroll: true });
    }
    view.container.scrollTop = scroll;
  }

  async function load(view) {
    if (!isCurrent(view) || view.mutating) return false;
    const manifestFn = hostBridge(view, 'botCapabilityManifest');
    const l2GetFn = hostBridge(view, 'deepseekL2ConfigGet');
    if (!view.supported && !manifestFn && !l2GetFn) return false;
    const ticket = ++view.epoch;
    view.loading = true;
    configureControls(view);
    try {
      let hubLoaded = !view.supported;
      if (view.supported) {
        if (typeof view.bridge?.getDshHubState !== 'function') throw new Error('DSH state unavailable');
        const result = await view.bridge.getDshHubState({ botId: view.botId });
        if (!isCurrent(view) || view.epoch !== ticket) return false;
        view.state = stateOf(result, view.botId);
        view.preference = preferenceOf(view.state.preference);
        hubLoaded = true;
      }
      if (manifestFn) {
        try {
          const mRes = await manifestFn(view.botId);
          const manifestMatchesBot = mRes?.ok === true
            && (!mRes.botId || mRes.botId === view.botId)
            && mRes.manifest?.schema === 'openbot.effective-capability-manifest/1'
            && mRes.manifest?.botId === view.botId;
          if (isCurrent(view) && view.epoch === ticket && manifestMatchesBot) {
            view.manifest = mRes.manifest;
            if (mRes.deepseekL2?.settings) view.l2Settings = mRes.deepseekL2.settings;
            if (mRes.deepseekL2?.credentialStatus) view.l2Status = mRes.deepseekL2.credentialStatus;
          }
        } catch (_) {}
      }
      if (l2GetFn && (!view.l2Settings || !manifestFn)) {
        try {
          const lRes = await l2GetFn(view.botId);
          if (isCurrent(view) && view.epoch === ticket && lRes?.ok === true) {
            view.l2Settings = lRes.settings || null;
            view.l2Status = lRes.credentialStatus || null;
          }
        } catch (_) {}
      }
      const bridgeDescribeFn = hostBridge(view, 'codexDshBridgeDescribe');
      const executorId = view.manifest?.executorIsolation?.executorId || '';
      if (bridgeDescribeFn && executorId && executorId !== 'dsh') {
        try {
          const bRes = await bridgeDescribeFn(view.botId);
          if (isCurrent(view) && view.epoch === ticket && bRes?.ok === true && (!bRes.botId || String(bRes.botId) === view.botId)) {
            view.codexBridge = bRes;
          }
        } catch (_) {}
      } else if (isCurrent(view) && view.epoch === ticket) {
        view.codexBridge = null;
      }
      if (!isCurrent(view) || view.epoch !== ticket) return false;
      view.loadFailed = !hubLoaded;
      return true;
    } catch (_) {
      if (!isCurrent(view) || view.epoch !== ticket) return false;
      view.state = null;
      view.preference = null;
      view.loadFailed = true;
      return false;
    } finally {
      if (isCurrent(view) && view.epoch === ticket) {
        view.loading = false;
        renderList(view);
      }
    }
  }

  async function mutate(view, request, confirm) {
    if (!isCurrent(view) || view.loading || view.mutating) return;
    const focused = document.activeElement;
    const focusKey = view.list.contains(focused) ? focused.dataset.obDshFocus : '';
    view.mutating = true;
    showFeedback(view, tr('正在保存…', 'Saving…'));
    configureControls(view);
    try {
      const result = await request();
      if (!isCurrent(view)) return;
      if (result?.ok === false) throw result;
      if (result?.botId !== undefined && String(result.botId) !== view.botId) throw new Error('Unexpected DSH mutation scope');
      confirm(result);
      showFeedback(view, '');
    } catch (error) {
      if (isCurrent(view)) showFeedback(view, mutationMessage(error), true);
    } finally {
      if (isCurrent(view)) {
        view.mutating = false;
        await load(view);
        if (isCurrent(view) && document.activeElement === document.body) {
          const replacement = focusKey && Array.from(view.list.querySelectorAll('[data-ob-dsh-focus]'))
            .find(control => control.dataset.obDshFocus === focusKey);
          const target = focused === view.toggle ? view.toggle : replacement || (focusKey ? view.add : null);
          if (target && !target.disabled) target.focus({ preventScroll: true });
        }
      }
    }
  }

  async function openMarket(view) {
    if (!isCurrent(view) || view.add.disabled || view.opening) return;
    view.opening = true;
    configureControls(view);
    showFeedback(view, '');
    try {
      const result = await view.onOpenMarket({ botId: view.botId, scopeKey: view.scopeKey,
        onClose: () => { if (isCurrent(view)) void load(view); } });
      if (result === false || result?.ok === false) throw new Error('Could not open Hub');
    } catch (_) {
      if (isCurrent(view)) showFeedback(view, tr('未能打开插件市场。', 'Could not open the plugin market.'), true);
    } finally {
      if (isCurrent(view)) {
        view.opening = false;
        configureControls(view);
      }
    }
  }

  function dispose(container) {
    const view = views.get(container);
    if (!view) return;
    views.delete(container);
    view.epoch++;
    container.replaceChildren();
  }

  function refresh(container, scope) {
    const view = views.get(container);
    if (!view || (scope && (String(scope.botId) !== view.botId || String(scope.scopeKey) !== view.scopeKey))) {
      return Promise.resolve(false);
    }
    return load(view);
  }

  function mount(container, options = {}) {
    if (!container || typeof container.replaceChildren !== 'function') return false;
    const botId = text(options.botId), scopeKey = text(options.scopeKey), supported = options.supported === true;
    const previous = views.get(container);
    if (previous && previous.botId === botId && previous.scopeKey === scopeKey && previous.supported === supported &&
        previous.bridge === options.bridge) {
      previous.onOpenMarket = options.onOpenMarket;
      configureControls(previous);
      return true;
    }
    dispose(container);
    if (!botId || !scopeKey) return false;

    const view = { container, botId, scopeKey, supported, bridge: options.bridge, onOpenMarket: options.onOpenMarket,
      epoch: 0, state: null, preference: null, expandedPlugins: new Set() };
    views.set(container, view);
    const shell = element('div', 'ob-dsh-cap');
    const header = element('header', 'ob-dsh-cap__header');
    const statusLine = element('div', 'ob-dsh-cap__status-line');
    view.statusDot = element('span', 'ob-dsh-cap__dot is-muted');
    view.statusDot.setAttribute('aria-hidden', 'true');
    view.statusText = element('h2', 'ob-dsh-cap__title', tr('插件', 'Plugins'));
    statusLine.append(view.statusDot, view.statusText);
    view.add = button('ob-dsh-cap__action is-primary', tr('+ 添加插件', '+ Add plugin'), () => void openMarket(view));
    header.append(statusLine, view.add);
    view.manifestBox = element('div', 'ob-dsh-cap__manifest');
    view.manifestBox.hidden = true;
    view.list = element('div', 'ob-dsh-cap__list');
    view.l2Box = element('div', 'ob-dsh-cap__l2');
    view.l2Box.hidden = true;
    view.settings = element('div', 'ob-dsh-cap__settings');
    view.settingsHead = element('div', 'ob-dsh-cap__sec-head');
    view.settingsHead.append(element('span', 'ob-dsh-cap__sec-title', tr('自动安装', 'Auto-install')));
    const switchRow = element('label', 'ob-dsh-cap__prop-row ob-dsh-cap__switch-row');
    const switchCopy = element('span', 'ob-dsh-cap__prop-copy');
    const help = element('span', 'ob-dsh-cap__meta', tr(
      '运行期自动拉取，不执行安装脚本',
      'Install on demand at runtime; install scripts are blocked'));
    help.dataset.uiDetailNote = 'true';
    help.id = 'ob-dsh-cap-help-' + (++nextId);
    switchCopy.append(element('span', 'ob-dsh-cap__prop-label', tr('按需安装插件', 'Install plugins as needed')), help);
    view.toggle = element('input', 'ob-dsh-cap__switch-input');
    view.toggle.type = 'checkbox';
    view.toggle.setAttribute('role', 'switch');
    view.toggle.setAttribute('aria-describedby', help.id);
    view.toggle.addEventListener('change', () => {
      if (!isCurrent(view) || !view.preference || view.toggle.disabled) return;
      const enabled = view.toggle.checked;
      const expectedRevision = view.preference.revision;
      void mutate(view, () => view.bridge.setDshHubAutoInstall({ botId, enabled, expectedRevision }), result => {
        const saved = preferenceOf(result?.preference ?? result?.result ?? result);
        if (!saved || saved.autoInstall !== enabled || saved.revision < expectedRevision) throw new Error('Unexpected DSH preference receipt');
        view.preference = saved;
      });
    });
    switchRow.append(switchCopy, view.toggle);
    view.settings.append(view.settingsHead, switchRow);
    view.feedback = element('p', 'ob-dsh-cap__feedback');
    view.feedback.setAttribute('role', 'status');
    shell.append(header, view.manifestBox, view.list, view.l2Box, view.settings, view.feedback);
    container.replaceChildren(shell);
    container.scrollTop = 0;
    renderList(view);
    if (supported || hostBridge(view, 'botCapabilityManifest') || hostBridge(view, 'deepseekL2ConfigGet') || hostBridge(view, 'codexDshBridgeDescribe')) void load(view);
    return true;
  }

  root.OpenBotDshCapabilities = Object.freeze({ mount, refresh, dispose });
})(window);
